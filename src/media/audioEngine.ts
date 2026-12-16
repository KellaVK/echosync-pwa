export interface AudioCaptureResult {
  blob: Blob;
  durationMs: number;
  waveform: number[];
}

export function extractWaveformPeaks(
  channelData: Float32Array,
  bucketCount = 96,
): number[] {
  if (channelData.length === 0 || bucketCount <= 0) {
    return Array.from({ length: Math.max(1, bucketCount) }, () => 0.08);
  }
  const blockSize = Math.max(1, Math.floor(channelData.length / bucketCount));
  const peaks: number[] = [];
  let maxPeak = 0.001;

  for (let i = 0; i < bucketCount; i++) {
    const start = i * blockSize;
    const end = Math.min(channelData.length, start + blockSize);
    let peak = 0;
    for (let j = start; j < end; j++) {
      const abs = Math.abs(channelData[j]);
      if (abs > peak) peak = abs;
    }
    if (peak > maxPeak) maxPeak = peak;
    peaks.push(peak);
  }

  return peaks.map((p) => Math.max(0.06, Math.min(1, p / maxPeak)));
}

export async function decodeAudioBlob(blob: Blob): Promise<{
  audioBuffer: AudioBuffer;
  waveform: number[];
  durationMs: number;
}> {
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx({ sampleRate: 48000 });
  try {
    const arrayBuffer = await blob.arrayBuffer();
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
    const channelData = audioBuffer.getChannelData(0);
    const waveform = extractWaveformPeaks(channelData, 100);
    const durationMs = Math.round(audioBuffer.duration * 1000);
    return { audioBuffer, waveform, durationMs };
  } finally {
    await ctx.close().catch(() => {});
  }
}

export function pickSupportedAudioMimeType(): string {
  const candidates = [
    'audio/mp4;codecs=mp4a.40.2',
    'audio/mp4',
    'audio/webm;codecs=opus',
    'audio/webm',
  ];
  for (const type of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type)) {
      return type;
    }
  }
  return '';
}

export class SoundPassRecorder {
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private startPerfMs = 0;
  private startAudioTime = 0;
  private isDemo = false;
  private demoOscInterval: number | null = null;

  async start(options: {
    demoMode: boolean;
    onConfirmedStart: () => void;
    onError: (msg: string) => void;
  }): Promise<void> {
    this.isDemo = options.demoMode;
    this.chunks = [];

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.audioCtx = new AudioCtx({ sampleRate: 48000 });
    if (this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume();
    }

    if (options.demoMode) {
      // Synthesize a clean offline ambient + soft cue audio stream so demo mode works without mic
      const dest = this.audioCtx.createMediaStreamDestination();
      const gain = this.audioCtx.createGain();
      gain.gain.value = 0.015;
      const osc = this.audioCtx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = 180;
      osc.connect(gain);
      gain.connect(dest);
      osc.start();

      // Pulse soft audio markers every ~3 seconds in demo mode so waveform has realistic peaks
      this.demoOscInterval = window.setInterval(() => {
        if (!this.audioCtx) return;
        const now = this.audioCtx.currentTime;
        const pulseOsc = this.audioCtx.createOscillator();
        const pulseGain = this.audioCtx.createGain();
        pulseOsc.frequency.setValueAtTime(340, now);
        pulseOsc.frequency.exponentialRampToValueAtTime(220, now + 0.18);
        pulseGain.gain.setValueAtTime(0.001, now);
        pulseGain.gain.linearRampToValueAtTime(0.22, now + 0.03);
        pulseGain.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
        pulseOsc.connect(pulseGain);
        pulseGain.connect(dest);
        pulseOsc.start(now);
        pulseOsc.stop(now + 0.28);
      }, 2800);

      this.stream = dest.stream;
    } else {
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            sampleRate: 48000,
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          },
          video: false,
        });
      } catch (err) {
        await this.cleanup();
        const msg =
          err instanceof DOMException && err.name === 'NotAllowedError'
            ? 'Microphone permission was denied. Allow microphone access or enable Demo Mode in More.'
            : 'Unable to access microphone. Check audio hardware or enable Demo Mode in More.';
        options.onError(msg);
        return;
      }

      const source = this.audioCtx.createMediaStreamSource(this.stream);
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 256;
      source.connect(this.analyser);
    }

    const mimeType = pickSupportedAudioMimeType();
    try {
      this.recorder = mimeType
        ? new MediaRecorder(this.stream, { mimeType, audioBitsPerSecond: 128000 })
        : new MediaRecorder(this.stream);
    } catch {
      this.recorder = new MediaRecorder(this.stream);
    }

    this.recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) {
        this.chunks.push(e.data);
      }
    };

    this.recorder.onstart = () => {
      this.startAudioTime = this.audioCtx ? this.audioCtx.currentTime : 0;
      this.startPerfMs = performance.now();
      options.onConfirmedStart();
    };

    this.recorder.onerror = () => {
      options.onError('Audio recorder encountered an interruption.');
    };

    this.recorder.start(250);
  }

  getMediaElapsedMs(): number {
    if (this.audioCtx && this.startAudioTime >= 0 && this.startPerfMs > 0) {
      const ctxDelta = (this.audioCtx.currentTime - this.startAudioTime) * 1000;
      if (ctxDelta > 0) return Math.round(ctxDelta);
    }
    if (this.startPerfMs > 0) {
      return Math.round(performance.now() - this.startPerfMs);
    }
    return 0;
  }

  getInputLevel(): number {
    if (!this.analyser) return this.isDemo ? 0.25 : 0;
    const data = new Uint8Array(this.analyser.frequencyBinCount);
    this.analyser.getByteTimeDomainData(data);
    let maxDev = 0;
    for (let i = 0; i < data.length; i++) {
      const dev = Math.abs(data[i] - 128) / 128;
      if (dev > maxDev) maxDev = dev;
    }
    return Math.min(1, maxDev * 2.2);
  }

  async stop(): Promise<AudioCaptureResult> {
    const recorder = this.recorder;
    if (!recorder || recorder.state === 'inactive') {
      await this.cleanup();
      throw new Error('Sound recorder was not active.');
    }

    const recordedElapsed = this.getMediaElapsedMs();

    const blob = await new Promise<Blob>((resolve, reject) => {
      recorder.onstop = () => {
        const type = recorder.mimeType || 'audio/webm';
        resolve(new Blob(this.chunks, { type }));
      };
      recorder.onerror = () => reject(new Error('Audio stop failed.'));
      recorder.stop();
    });

    await this.cleanup();

    try {
      const decoded = await decodeAudioBlob(blob);
      return {
        blob,
        durationMs: decoded.durationMs > 200 ? decoded.durationMs : recordedElapsed,
        waveform: decoded.waveform,
      };
    } catch {
      return {
        blob,
        durationMs: Math.max(500, recordedElapsed),
        waveform: Array.from({ length: 80 }, (_, i) => 0.12 + 0.35 * Math.abs(Math.sin(i * 0.4))),
      };
    }
  }

  async cancel(): Promise<void> {
    if (this.recorder && this.recorder.state !== 'inactive') {
      try {
        this.recorder.stop();
      } catch {
        // ignore
      }
    }
    await this.cleanup();
  }

  private async cleanup(): Promise<void> {
    if (this.demoOscInterval !== null) {
      clearInterval(this.demoOscInterval);
      this.demoOscInterval = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.audioCtx) {
      await this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    this.analyser = null;
    this.recorder = null;
    this.startPerfMs = 0;
  }
}
