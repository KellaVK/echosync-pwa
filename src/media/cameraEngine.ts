import type { FingerValue, LensFactor, Orientation } from '../core/types';
import { ensureAudioContextRunning, getUnlockedAudioContext } from './audioContext';

export interface SinglePassCaptureResult {
  videoBlob: Blob;
  durationMs: number;
  width: number;
  height: number;
  thumbnailDataUrl: string;
}

export function getTargetDimensions(orientation: Orientation): { width: number; height: number } {
  return orientation === 'portrait'
    ? { width: 720, height: 1280 }
    : { width: 1280, height: 720 };
}

export function getLensZoomMultiplier(lens: LensFactor): number {
  switch (lens) {
    case '0.5':
      return 0.85;
    case '1x':
      return 1.0;
    case '2':
      return 1.85;
  }
}

export function pickSupportedCombinedMimeType(): string {
  const candidates = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  for (const type of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type)) {
      return type;
    }
  }
  return '';
}

export function isIOSCameraBrowser(): boolean {
  const ua = navigator.userAgent ?? '';
  return /iPhone|iPad|iPod/.test(ua) ||
    (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

export function cameraCoverCrop(vw: number, vh: number, width: number, height: number, zoom = 1) {
  const scale = Math.min(vw / width, vh / height) / Math.max(1, zoom);
  const sw = width * scale;
  const sh = height * scale;
  return { sx: (vw - sw) / 2, sy: (vh - sh) / 2, sw, sh };
}

export class CameraEngine {
  private stream: MediaStream | null = null;
  private videoEl: HTMLVideoElement;
  private facingMode: 'environment' | 'user' = 'environment';
  private isSimulated = false;
  private torchOn = false;
  private lens: LensFactor = '1x';
  private exposureBias = 0;

  private recordCanvas: HTMLCanvasElement;
  private recordCtx: CanvasRenderingContext2D;
  private drawRaf: number | null = null;

  // Single-pass synchronized A/V MediaRecorder (NO competing audio recorder)
  private avRecorder: MediaRecorder | null = null;
  private micStream: MediaStream | null = null;
  private demoOsc: OscillatorNode | null = null;
  private demoGain: GainNode | null = null;
  private demoAudioInterval: number | null = null;
  private avChunks: Blob[] = [];
  private recordStartMs = 0;
  private simulatedFingerHint: FingerValue | null = null;
  private simPhase = 0;

  constructor(videoEl: HTMLVideoElement) {
    this.videoEl = videoEl;
    this.recordCanvas = document.createElement('canvas');
    const ctx = this.recordCanvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('2D canvas context unavailable');
    this.recordCtx = ctx;
  }

  get usingSimulatedFeed(): boolean {
    return this.isSimulated;
  }

  get currentFacingMode(): 'environment' | 'user' {
    return this.facingMode;
  }

  get isTorchOn(): boolean {
    return this.torchOn;
  }

  setSimulatedFingerHint(fingers: FingerValue | null): void {
    this.simulatedFingerHint = fingers;
  }

  setExposureBias(bias: number): void {
    this.exposureBias = Math.max(-1, Math.min(1, bias));
    this.videoEl.style.filter = `brightness(${(1 + this.exposureBias * 0.35).toFixed(2)})`;
  }

  setOrientation(orientation: Orientation): void {
    this.videoEl.dataset.orientation = orientation;
  }

  async setLens(lens: LensFactor): Promise<void> {
    this.lens = lens;
    const track = this.stream?.getVideoTracks()[0];
    if (track && typeof track.getCapabilities === 'function') {
      const caps = track.getCapabilities() as MediaTrackCapabilities & {
        zoom?: { min: number; max: number };
      };
      if (caps.zoom) {
        const requested = lens === '0.5' ? caps.zoom.min : lens === '1x' ? 1 : Math.min(caps.zoom.max, 2);
        const clamped = Math.max(caps.zoom.min, Math.min(caps.zoom.max, requested));
        try {
          await track.applyConstraints({
            advanced: [{ zoom: clamped } as unknown as MediaTrackConstraintSet],
          });
          return;
        } catch {
          // Digital zoom fallback
        }
      }
    }
  }

  async toggleTorch(): Promise<boolean> {
    this.torchOn = !this.torchOn;
    const track = this.stream?.getVideoTracks()[0];
    if (track && typeof track.applyConstraints === 'function') {
      try {
        await track.applyConstraints({
          advanced: [{ torch: this.torchOn } as unknown as MediaTrackConstraintSet],
        });
      } catch {
        // Unsupported on this lens/device
      }
    }
    return this.torchOn;
  }

  async startPreview(options: {
    facingMode?: 'environment' | 'user';
    demoMode?: boolean;
  } = {}): Promise<{ ok: boolean; simulated: boolean }> {
    if (options.facingMode) {
      this.facingMode = options.facingMode;
    }

    if (options.demoMode || !navigator.mediaDevices?.getUserMedia) {
      this.activateSimulatedFeed();
      return { ok: true, simulated: true };
    }

    this.stopPreviewStreamOnly();

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: this.facingMode },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
          frameRate: { ideal: 30 },
        },
        audio: false,
      });

      this.stream = stream;
      this.isSimulated = false;
      this.videoEl.srcObject = stream;
      this.videoEl.muted = true;
      this.videoEl.playsInline = true;
      await this.videoEl.play().catch(() => {});
      await this.setLens(this.lens);
      return { ok: true, simulated: false };
    } catch {
      this.activateSimulatedFeed();
      return { ok: true, simulated: true };
    }
  }

  private activateSimulatedFeed(): void {
    this.stopPreviewStreamOnly();
    this.isSimulated = true;
  }

  async flipCamera(demoMode: boolean): Promise<{ ok: boolean; simulated: boolean }> {
    const next = this.facingMode === 'environment' ? 'user' : 'environment';
    this.torchOn = false;
    return this.startPreview({ facingMode: next, demoMode });
  }

  renderSimulatedFrame(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    showHandHint = false,
  ): void {
    this.simPhase += 0.025;
    const grad = ctx.createLinearGradient(0, 0, width, height);
    grad.addColorStop(0, '#14171c');
    grad.addColorStop(0.55, '#1e2229');
    grad.addColorStop(1, '#0d0f13');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    const rad = ctx.createRadialGradient(
      width * 0.5,
      height * 0.45,
      width * 0.08,
      width * 0.5,
      height * 0.5,
      Math.max(width, height) * 0.72,
    );
    rad.addColorStop(0, 'rgba(255, 224, 178, 0.14)');
    rad.addColorStop(0.5, 'rgba(130, 160, 200, 0.05)');
    rad.addColorStop(1, 'rgba(0, 0, 0, 0.55)');
    ctx.fillStyle = rad;
    ctx.fillRect(0, 0, width, height);

    for (let i = 0; i < 4; i++) {
      const bx = width * (0.25 + 0.5 * (0.5 + 0.4 * Math.sin(this.simPhase * 0.7 + i * 1.7)));
      const by = height * (0.2 + 0.55 * (0.5 + 0.4 * Math.cos(this.simPhase * 0.5 + i * 2.1)));
      const br = Math.min(width, height) * (0.09 + i * 0.02);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.03)';
      ctx.beginPath();
      ctx.arc(bx, by, br, 0, Math.PI * 2);
      ctx.fill();
    }

    if (showHandHint && this.simulatedFingerHint !== null) {
      const count = this.simulatedFingerHint;
      ctx.save();
      ctx.translate(width * 0.5, height * 0.62);
      const scale = Math.min(width, height) / 700;
      ctx.scale(scale, scale);

      ctx.fillStyle = 'rgba(232, 196, 168, 0.88)';
      ctx.beginPath();
      ctx.roundRect(-72, -30, 144, 155, 44);
      ctx.fill();

      ctx.fillStyle = 'rgba(214, 178, 150, 0.84)';
      ctx.fillRect(-46, 110, 92, 140);

      const fingerPositions = [
        { x: -56, y: -150, w: 24, h: 135, angle: -0.14 },
        { x: -24, y: -178, w: 25, h: 162, angle: -0.04 },
        { x: 10, y: -186, w: 25, h: 170, angle: 0.03 },
        { x: 43, y: -162, w: 23, h: 146, angle: 0.1 },
        { x: -96, y: -56, w: 26, h: 98, angle: -0.58 },
      ];

      for (let i = 0; i < count; i++) {
        const f = fingerPositions[i];
        ctx.save();
        ctx.translate(f.x, f.y + f.h * 0.5);
        ctx.rotate(f.angle);
        ctx.fillStyle = 'rgba(240, 206, 178, 0.94)';
        ctx.beginPath();
        ctx.roundRect(-f.w * 0.5, -f.h * 0.5, f.w, f.h, f.w * 0.48);
        ctx.fill();
        ctx.restore();
      }
      ctx.restore();
    }
  }

  private drawCleanRecordingFrame(): void {
    const { width, height } = this.recordCanvas;
    const ctx = this.recordCtx;

    if (this.isSimulated || this.videoEl.readyState < 2 || this.videoEl.videoWidth === 0) {
      this.renderSimulatedFrame(ctx, width, height, false);
      return;
    }

    this.renderLivePreview(ctx, width, height);
  }

  renderLivePreview(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
    if (this.videoEl.readyState < 2 || !this.videoEl.videoWidth || !this.videoEl.videoHeight) return false;
    const { sx, sy, sw, sh } = cameraCoverCrop(
      this.videoEl.videoWidth, this.videoEl.videoHeight, width, height,
      getLensZoomMultiplier(this.lens),
    );

    ctx.save();
    ctx.filter = `brightness(${(1 + this.exposureBias * 0.35).toFixed(2)})`;
    if (this.facingMode === 'user') {
      ctx.translate(width, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(this.videoEl, sx, sy, sw, sh, 0, 0, width, height);
    ctx.restore();
    return true;
  }

  private async acquireAudioStream(demoMode: boolean): Promise<MediaStream> {
    if (!demoMode) {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Microphone API unavailable. Enable Studio Demo Mode in settings to simulate audio.');
      }
      // On iOS, use one native A/V session instead of adding a separate
      // microphone session while the camera-only preview is active.
      if (isIOSCameraBrowser() && !this.isSimulated) {
        this.stopPreviewStreamOnly();
        try {
          const stream = await navigator.mediaDevices.getUserMedia({
            video: {
              facingMode: { ideal: this.facingMode },
              width: { ideal: 1920 },
              height: { ideal: 1080 },
              frameRate: { ideal: 30 },
            },
            audio: true,
          });
          this.stream = stream;
          this.micStream = new MediaStream(stream.getAudioTracks());
          const videoTrack = stream.getVideoTracks()[0];
          if (!videoTrack) throw new Error('The recording session returned no camera track.');
          if (!this.micStream.getAudioTracks().some((track) => track.readyState === 'live')) {
            throw new Error('The recording session returned no live microphone track.');
          }
          // Do not attach the microphone to the preview player.
          this.videoEl.srcObject = new MediaStream([videoTrack]);
          this.videoEl.muted = true;
          this.videoEl.playsInline = true;
          await this.videoEl.play();
          await this.setLens(this.lens);
          if (this.torchOn) {
            await videoTrack.applyConstraints({
              advanced: [{ torch: true } as unknown as MediaTrackConstraintSet],
            }).catch(() => {});
          }
        } catch (err) {
          this.micStream = null;
          void this.startPreview();
          throw err;
        }
      } else {
        this.micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          },
          video: false,
        });
      }
      if (this.micStream.getAudioTracks().length === 0) {
        throw new Error('Microphone stream returned no active audio tracks.');
      }
      return this.micStream;
    }

    const ctx = getUnlockedAudioContext();
    await ensureAudioContextRunning(ctx);

    const dest = ctx.createMediaStreamDestination();
    const gain = ctx.createGain();
    gain.gain.value = 0.03;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = 180;
    osc.connect(gain);
    gain.connect(dest);
    osc.start();
    this.demoOsc = osc;
    this.demoGain = gain;

    this.demoAudioInterval = window.setInterval(() => {
      const now = ctx.currentTime;
      const pulseOsc = ctx.createOscillator();
      const pulseGain = ctx.createGain();
      pulseOsc.frequency.setValueAtTime(440, now);
      pulseOsc.frequency.exponentialRampToValueAtTime(280, now + 0.16);
      pulseGain.gain.setValueAtTime(0.001, now);
      pulseGain.gain.linearRampToValueAtTime(0.32, now + 0.02);
      pulseGain.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
      pulseOsc.connect(pulseGain);
      pulseGain.connect(dest);
      pulseOsc.start(now);
      pulseOsc.stop(now + 0.25);
    }, 1500);

    this.micStream = dest.stream;
    return dest.stream;
  }

  async startSinglePassRecording(options: {
    orientation: Orientation;
    lens: LensFactor;
    demoMode: boolean;
    onConfirmedStart: () => void;
    onError: (msg: string) => void;
  }): Promise<void> {
    this.setOrientation(options.orientation);
    this.lens = options.lens;
    const dims = getTargetDimensions(options.orientation);
    this.recordCanvas.width = dims.width;
    this.recordCanvas.height = dims.height;
    this.avChunks = [];

    let audioStream: MediaStream;
    try {
      audioStream = await this.acquireAudioStream(options.demoMode);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Microphone access was denied or unavailable.';
      options.onError(msg);
      return;
    }

    // Re-resume unlocked AudioContext if demo mode or compositor needs it running
    if (options.demoMode) {
      const ctx = getUnlockedAudioContext();
      try {
        await ensureAudioContextRunning(ctx);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'AudioContext failed to start.';
        options.onError(msg);
        return;
      }
    }

    this.drawCleanRecordingFrame();
    const canvasStream = this.recordCanvas.captureStream(30);
    const combinedStream = new MediaStream([
      ...canvasStream.getVideoTracks(),
      ...audioStream.getAudioTracks(),
    ]);

    const combinedMime = pickSupportedCombinedMimeType();
    try {
      this.avRecorder = combinedMime
        ? new MediaRecorder(combinedStream, {
            mimeType: combinedMime,
            videoBitsPerSecond: 4_000_000,
            audioBitsPerSecond: 128_000,
          })
        : new MediaRecorder(combinedStream, {
            videoBitsPerSecond: 4_000_000,
            audioBitsPerSecond: 128_000,
          });
    } catch {
      this.avRecorder = new MediaRecorder(combinedStream);
    }

    const loop = () => {
      this.drawCleanRecordingFrame();
      this.drawRaf = requestAnimationFrame(loop);
    };
    this.drawRaf = requestAnimationFrame(loop);

    this.avRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.avChunks.push(e.data);
    };

    this.avRecorder.onstart = () => {
      this.recordStartMs = performance.now();
      options.onConfirmedStart();
    };
    this.avRecorder.onerror = () => {
      options.onError('Recording encountered an interruption.');
    };

    // Start without timeslice so Safari writes a clean single-atom MP4
    this.avRecorder.start();
  }

  getRecordingElapsedMs(): number {
    if (this.recordStartMs <= 0) return 0;
    return Math.max(0, Math.round(performance.now() - this.recordStartMs));
  }

  async stopSinglePassRecording(): Promise<SinglePassCaptureResult> {
    const avRecorder = this.avRecorder;
    const elapsed = this.getRecordingElapsedMs();

    if (this.drawRaf !== null) {
      cancelAnimationFrame(this.drawRaf);
      this.drawRaf = null;
    }

    const thumbnailDataUrl = this.captureThumbnailDataUrl();

    if (!avRecorder || avRecorder.state === 'inactive') {
      await this.cleanupRecordingTracks();
      throw new Error('Recorder was not active.');
    }

    const videoBlob = await new Promise<Blob>((resolve, reject) => {
      avRecorder.onstop = () => {
        const type = avRecorder.mimeType || 'video/webm';
        resolve(new Blob(this.avChunks, { type }));
      };
      avRecorder.onerror = () => reject(new Error('Video stop failed.'));
      avRecorder.stop();
    });

    await this.cleanupRecordingTracks();

    return {
      videoBlob,
      durationMs: Math.max(400, elapsed),
      width: this.recordCanvas.width,
      height: this.recordCanvas.height,
      thumbnailDataUrl,
    };
  }

  async cancelSinglePassRecording(): Promise<void> {
    if (this.drawRaf !== null) {
      cancelAnimationFrame(this.drawRaf);
      this.drawRaf = null;
    }
    if (this.avRecorder && this.avRecorder.state !== 'inactive') {
      try {
        this.avRecorder.stop();
      } catch {
        // ignore
      }
    }
    await this.cleanupRecordingTracks();
  }

  private async cleanupRecordingTracks(): Promise<void> {
    if (this.demoAudioInterval !== null) {
      clearInterval(this.demoAudioInterval);
      this.demoAudioInterval = null;
    }
    if (this.demoOsc) {
      try {
        this.demoOsc.stop();
      } catch {
        // ignore
      }
      this.demoOsc.disconnect();
      this.demoOsc = null;
    }
    if (this.demoGain) {
      this.demoGain.disconnect();
      this.demoGain = null;
    }
    if (this.micStream) {
      for (const t of this.micStream.getTracks()) {
        t.stop();
      }
      this.micStream = null;
    }
    this.avRecorder = null;
    this.recordStartMs = 0;
  }

  captureThumbnailDataUrl(): string {
    try {
      const thumbCanvas = document.createElement('canvas');
      thumbCanvas.width = 160;
      thumbCanvas.height = 160;
      const tCtx = thumbCanvas.getContext('2d');
      if (!tCtx) return '';
      const sw = this.recordCanvas.width;
      const sh = this.recordCanvas.height;
      const side = Math.min(sw, sh);
      const sx = (sw - side) * 0.5;
      const sy = (sh - side) * 0.5;
      tCtx.drawImage(this.recordCanvas, sx, sy, side, side, 0, 0, 160, 160);
      return thumbCanvas.toDataURL('image/jpeg', 0.8);
    } catch {
      return '';
    }
  }

  private stopPreviewStreamOnly(): void {
    if (this.stream) {
      for (const t of this.stream.getTracks()) {
        t.stop();
      }
      this.stream = null;
    }
    this.videoEl.srcObject = null;
  }

  dispose(): void {
    void this.cancelSinglePassRecording();
    this.stopPreviewStreamOnly();
  }
}
