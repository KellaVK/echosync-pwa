import type { FingerValue, LensFactor, Orientation } from '../core/types';
import { encodePcmToWavBlob, getUnlockedAudioContext } from './audioContext';

export interface EncodedVideoEntry {
  chunk: EncodedVideoChunk;
  meta?: EncodedVideoChunkMetadata;
}

export interface SinglePassCaptureResult {
  encodedVideoChunks?: EncodedVideoEntry[];
  videoBlob?: Blob;
  audioBlob: Blob;
  rawPcm: Float32Array;
  pcmSampleRate: number;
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

export function pickSupportedVideoOnlyMimeType(): string {
  const candidates = [
    'video/mp4;codecs=avc1.42E01E',
    'video/mp4',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  for (const type of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type)) {
      return type;
    }
  }
  return '';
}

async function canUseLiveVideoEncoder(width: number, height: number): Promise<boolean> {
  if (
    typeof VideoEncoder === 'undefined' ||
    typeof AudioEncoder === 'undefined' ||
    typeof VideoFrame === 'undefined' ||
    typeof AudioData === 'undefined'
  ) {
    return false;
  }
  try {
    const vCheck = await VideoEncoder.isConfigSupported({
      codec: 'avc1.42E01F',
      width,
      height,
      bitrate: 3_500_000,
      framerate: 30,
      hardwareAcceleration: 'prefer-hardware',
    });
    if (!vCheck.supported) return false;

    for (const ch of [1, 2]) {
      for (const sr of [48000, 44100]) {
        const aCheck = await AudioEncoder.isConfigSupported({
          codec: 'mp4a.40.2',
          sampleRate: sr,
          numberOfChannels: ch,
          bitrate: 128_000,
        });
        if (aCheck.supported) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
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

  // Live WebCodecs VideoEncoder state
  private liveVideoEncoder: VideoEncoder | null = null;
  private encodedVideoChunks: EncodedVideoEntry[] = [];
  private encodedFrameCount = 0;
  private lastEncodedPerfMs = 0;
  private lastEncodedTimestampUs = -1;

  // Fallback MediaRecorder (video-only)
  private videoRecorder: MediaRecorder | null = null;
  private videoChunks: Blob[] = [];

  // Direct PCM Audio Capture state
  private micStream: MediaStream | null = null;
  private micSourceNode: MediaStreamAudioSourceNode | null = null;
  private scriptProcessor: ScriptProcessorNode | null = null;
  private muteGain: GainNode | null = null;
  private demoOsc: OscillatorNode | null = null;
  private demoGain: GainNode | null = null;
  private demoAudioInterval: number | null = null;
  private pcmChunks: Float32Array[] = [];
  private pcmSampleRate = 48000;
  private isCapturingAudio = false;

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

    const vw = this.videoEl.videoWidth;
    const vh = this.videoEl.videoHeight;
    const targetRatio = width / height;
    const sourceRatio = vw / vh;

    let sx = 0;
    let sy = 0;
    let sw = vw;
    let sh = vh;

    if (sourceRatio > targetRatio) {
      sw = vh * targetRatio;
      sx = (vw - sw) * 0.5;
    } else {
      sh = vw / targetRatio;
      sy = (vh - sh) * 0.5;
    }

    const zoom = Math.max(1, getLensZoomMultiplier(this.lens));
    if (zoom > 1) {
      const zw = sw / zoom;
      const zh = sh / zoom;
      sx += (sw - zw) * 0.5;
      sy += (sh - zh) * 0.5;
      sw = zw;
      sh = zh;
    }

    ctx.save();
    ctx.filter = `brightness(${(1 + this.exposureBias * 0.35).toFixed(2)})`;
    if (this.facingMode === 'user') {
      ctx.translate(width, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(this.videoEl, sx, sy, sw, sh, 0, 0, width, height);
    ctx.restore();
  }

  private async setupDirectPcmCapture(demoMode: boolean): Promise<void> {
    const ctx = getUnlockedAudioContext();
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    this.pcmSampleRate = ctx.sampleRate;
    this.pcmChunks = [];
    this.isCapturingAudio = false;

    const processor = ctx.createScriptProcessor(4096, 1, 1);
    const muteGain = ctx.createGain();
    muteGain.gain.value = 0;

    processor.onaudioprocess = (ev) => {
      if (!this.isCapturingAudio) return;
      const input = ev.inputBuffer.getChannelData(0);
      this.pcmChunks.push(new Float32Array(input));
    };

    processor.connect(muteGain);
    muteGain.connect(ctx.destination);
    this.scriptProcessor = processor;
    this.muteGain = muteGain;

    let usingMic = false;
    if (!demoMode && navigator.mediaDevices?.getUserMedia) {
      try {
        this.micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            sampleRate: 48000,
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          },
          video: false,
        });
        this.micSourceNode = ctx.createMediaStreamSource(this.micStream);
        this.micSourceNode.connect(processor);
        usingMic = true;
      } catch {
        // Fall through to demo tone generator if mic denied/unavailable
      }
    }

    if (!usingMic) {
      const demoGain = ctx.createGain();
      demoGain.gain.value = 0.03;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = 180;
      osc.connect(demoGain);
      demoGain.connect(processor);
      osc.start();

      this.demoOsc = osc;
      this.demoGain = demoGain;

      // Audible cue pulses in demo mode so speakers/tests verify clear audio
      this.demoAudioInterval = window.setInterval(() => {
        if (!this.isCapturingAudio) return;
        const now = ctx.currentTime;
        const pulseOsc = ctx.createOscillator();
        const pulseGain = ctx.createGain();
        pulseOsc.frequency.setValueAtTime(440, now);
        pulseOsc.frequency.exponentialRampToValueAtTime(280, now + 0.16);
        pulseGain.gain.setValueAtTime(0.001, now);
        pulseGain.gain.linearRampToValueAtTime(0.32, now + 0.02);
        pulseGain.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
        pulseOsc.connect(pulseGain);
        pulseGain.connect(processor);
        pulseOsc.start(now);
        pulseOsc.stop(now + 0.25);
      }, 1500);
    }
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

    this.encodedVideoChunks = [];
    this.encodedFrameCount = 0;
    this.lastEncodedPerfMs = 0;
    this.lastEncodedTimestampUs = -1;
    this.videoChunks = [];

    await this.setupDirectPcmCapture(options.demoMode);
    this.drawCleanRecordingFrame();

    const useWebCodecs = await canUseLiveVideoEncoder(dims.width, dims.height);

    if (useWebCodecs) {
      try {
        const encoder = new VideoEncoder({
          output: (chunk, meta) => {
            this.encodedVideoChunks.push({ chunk, meta });
          },
          error: () => {
            options.onError('Video encoder error');
          },
        });
        encoder.configure({
          codec: 'avc1.42E01F',
          width: dims.width,
          height: dims.height,
          bitrate: 3_500_000,
          framerate: 30,
          hardwareAcceleration: 'prefer-hardware',
        });
        this.liveVideoEncoder = encoder;

        this.recordStartMs = performance.now();
        this.isCapturingAudio = true;

        const encodeNow = (now: number) => {
          this.drawCleanRecordingFrame();
          if (this.encodedFrameCount === 0 || now - this.lastEncodedPerfMs >= 33.0) {
            const rawUs = Math.max(0, Math.round((now - this.recordStartMs) * 1000));
            const tsUs =
              this.encodedFrameCount === 0
                ? 0
                : Math.max(this.lastEncodedTimestampUs + 1000, rawUs);
            this.lastEncodedTimestampUs = tsUs;
            this.lastEncodedPerfMs = now;

            try {
              const vf = new VideoFrame(this.recordCanvas, {
                timestamp: tsUs,
                duration: 33_333,
              });
              encoder.encode(vf, { keyFrame: this.encodedFrameCount % 30 === 0 });
              vf.close();
              this.encodedFrameCount += 1;
            } catch {
              // Skip dropped frame safely
            }
          }
          this.drawRaf = requestAnimationFrame(encodeNow);
        };

        this.drawRaf = requestAnimationFrame(encodeNow);
        options.onConfirmedStart();
        return;
      } catch {
        this.liveVideoEncoder = null;
      }
    }

    // Fallback: video-only MediaRecorder + direct PCM audio capture
    const canvasStream = this.recordCanvas.captureStream(30);
    const mimeType = pickSupportedVideoOnlyMimeType();
    try {
      this.videoRecorder = mimeType
        ? new MediaRecorder(canvasStream, { mimeType, videoBitsPerSecond: 4_000_000 })
        : new MediaRecorder(canvasStream, { videoBitsPerSecond: 4_000_000 });
    } catch {
      this.videoRecorder = new MediaRecorder(canvasStream);
    }

    const loop = () => {
      this.drawCleanRecordingFrame();
      this.drawRaf = requestAnimationFrame(loop);
    };
    this.drawRaf = requestAnimationFrame(loop);

    this.videoRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.videoChunks.push(e.data);
    };

    this.videoRecorder.onstart = () => {
      this.recordStartMs = performance.now();
      this.isCapturingAudio = true;
      options.onConfirmedStart();
    };

    this.videoRecorder.onerror = () => {
      options.onError('Video recorder encountered an interruption.');
    };

    this.videoRecorder.start(200);
  }

  getRecordingElapsedMs(): number {
    if (this.recordStartMs <= 0) return 0;
    return Math.max(0, Math.round(performance.now() - this.recordStartMs));
  }

  private assemblePcm(durationMs: number): Float32Array {
    const totalRaw = this.pcmChunks.reduce((sum, c) => sum + c.length, 0);
    const raw = new Float32Array(totalRaw);
    let offset = 0;
    for (const chunk of this.pcmChunks) {
      raw.set(chunk, offset);
      offset += chunk.length;
    }

    const expectedSamples = Math.max(
      1,
      Math.round((durationMs / 1000) * this.pcmSampleRate),
    );
    if (raw.length === expectedSamples) return raw;

    const aligned = new Float32Array(expectedSamples);
    if (raw.length > expectedSamples) {
      aligned.set(raw.subarray(0, expectedSamples));
    } else if (raw.length > 0) {
      aligned.set(raw, 0);
      // Fill any tiny end-buffer gap (<85ms) with trailing sample to prevent clicks
      const last = raw[raw.length - 1];
      for (let i = raw.length; i < expectedSamples; i++) {
        aligned[i] = last;
      }
    }
    return aligned;
  }

  async stopSinglePassRecording(): Promise<SinglePassCaptureResult> {
    this.isCapturingAudio = false;
    const elapsed = Math.max(400, this.getRecordingElapsedMs());

    if (this.drawRaf !== null) {
      cancelAnimationFrame(this.drawRaf);
      this.drawRaf = null;
    }

    const thumbnailDataUrl = this.captureThumbnailDataUrl();
    const rawPcm = this.assemblePcm(elapsed);
    const audioBlob = encodePcmToWavBlob(rawPcm, this.pcmSampleRate);

    if (this.liveVideoEncoder) {
      const encoder = this.liveVideoEncoder;
      this.liveVideoEncoder = null;
      try {
        await encoder.flush();
        encoder.close();
      } catch {
        // Ignore close error
      }
      const chunks = [...this.encodedVideoChunks];
      await this.cleanupAudioNodes();
      this.recordStartMs = 0;

      return {
        encodedVideoChunks: chunks,
        audioBlob,
        rawPcm,
        pcmSampleRate: this.pcmSampleRate,
        durationMs: elapsed,
        width: this.recordCanvas.width,
        height: this.recordCanvas.height,
        thumbnailDataUrl,
      };
    }

    const recorder = this.videoRecorder;
    if (!recorder || recorder.state === 'inactive') {
      await this.cleanupAudioNodes();
      this.videoRecorder = null;
      this.recordStartMs = 0;
      throw new Error('Recorder was not active.');
    }

    const videoBlob = await new Promise<Blob>((resolve, reject) => {
      recorder.onstop = () => {
        const type = recorder.mimeType || 'video/webm';
        resolve(new Blob(this.videoChunks, { type }));
      };
      recorder.onerror = () => reject(new Error('Video stop failed.'));
      recorder.stop();
    });

    await this.cleanupAudioNodes();
    this.videoRecorder = null;
    this.recordStartMs = 0;

    return {
      videoBlob,
      audioBlob,
      rawPcm,
      pcmSampleRate: this.pcmSampleRate,
      durationMs: elapsed,
      width: this.recordCanvas.width,
      height: this.recordCanvas.height,
      thumbnailDataUrl,
    };
  }

  async cancelSinglePassRecording(): Promise<void> {
    this.isCapturingAudio = false;
    if (this.drawRaf !== null) {
      cancelAnimationFrame(this.drawRaf);
      this.drawRaf = null;
    }
    if (this.liveVideoEncoder) {
      try {
        this.liveVideoEncoder.close();
      } catch {
        // ignore
      }
      this.liveVideoEncoder = null;
    }
    if (this.videoRecorder && this.videoRecorder.state !== 'inactive') {
      try {
        this.videoRecorder.stop();
      } catch {
        // ignore
      }
    }
    this.videoRecorder = null;
    this.recordStartMs = 0;
    await this.cleanupAudioNodes();
  }

  private async cleanupAudioNodes(): Promise<void> {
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
    if (this.micSourceNode) {
      this.micSourceNode.disconnect();
      this.micSourceNode = null;
    }
    if (this.scriptProcessor) {
      this.scriptProcessor.disconnect();
      this.scriptProcessor.onaudioprocess = null;
      this.scriptProcessor = null;
    }
    if (this.muteGain) {
      this.muteGain.disconnect();
      this.muteGain = null;
    }
    if (this.micStream) {
      for (const t of this.micStream.getTracks()) {
        t.stop();
      }
      this.micStream = null;
    }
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
