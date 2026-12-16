import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import { TIMING_CONSTANTS, computeAutoSyncPlan } from '../core/timing';
import type { Orientation } from '../core/types';
import { ensureAudioContextRunning, getUnlockedAudioContext } from './audioContext';
import { decodeAudioBlob } from './audioEngine';
import { getTargetDimensions } from './cameraEngine';

export interface CompositeResult {
  blob: Blob;
  mimeType: string;
  fileName: string;
  durationMs: number;
  width: number;
  height: number;
  pipeline: 'webcodecs-mp4' | 'mediarecorder-fallback';
}

export interface CompositeOptions {
  pictureBlob: Blob;
  soundBlob?: Blob;
  soundDurationMs: number;
  pictureDurationMs: number;
  audioShiftMs?: number;
  orientation: Orientation;
  onProgress?: (fraction: number, label: string) => void;
}

export function validateDurationAlignment(
  soundDurationMs: number,
  pictureDurationMs: number,
): { ok: boolean; shortfallMs: number; message?: string } {
  const shortfallMs = Math.max(0, soundDurationMs - pictureDurationMs);
  if (shortfallMs > TIMING_CONSTANTS.FRAME_DURATION_30FPS_MS + 10) {
    return {
      ok: false,
      shortfallMs,
      message: `Picture pass was ${(shortfallMs / 1000).toFixed(2)} s shorter than sound.`,
    };
  }
  return { ok: true, shortfallMs };
}

async function pickAudioEncoderConfig(): Promise<{
  sampleRate: number;
  numberOfChannels: number;
} | null> {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') {
    return null;
  }
  const attempts = [
    { sampleRate: 48000, numberOfChannels: 1 },
    { sampleRate: 48000, numberOfChannels: 2 },
    { sampleRate: 44100, numberOfChannels: 2 },
    { sampleRate: 44100, numberOfChannels: 1 },
  ];
  for (const cfg of attempts) {
    try {
      const res = await AudioEncoder.isConfigSupported({
        codec: 'mp4a.40.2',
        sampleRate: cfg.sampleRate,
        numberOfChannels: cfg.numberOfChannels,
        bitrate: 128_000,
      });
      if (res.supported) return cfg;
    } catch {
      // try next
    }
  }
  return null;
}

async function getWebCodecsMp4Config(
  width: number,
  height: number,
): Promise<{ sampleRate: number; numberOfChannels: number } | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return null;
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
    if (!vCheck.supported) return null;
    return await pickAudioEncoderConfig();
  } catch {
    return null;
  }
}

async function loadVideoElement(blob: Blob): Promise<HTMLVideoElement> {
  const url = URL.createObjectURL(blob);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = url;

  await new Promise<void>((resolve, reject) => {
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onErr = () => {
      cleanup();
      reject(new Error('Failed to load recorded video for composition.'));
    };
    const cleanup = () => {
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('error', onErr);
    };
    video.addEventListener('loadeddata', onReady);
    video.addEventListener('error', onErr);
  });

  // Fix Chrome MediaRecorder WebM Infinity duration so frame seeking is exact
  if (video.duration === Infinity) {
    await new Promise<void>((resolve) => {
      const done = () => {
        video.removeEventListener('timeupdate', done);
        video.currentTime = 0;
        resolve();
      };
      video.addEventListener('timeupdate', done, { once: true });
      video.currentTime = 1e101;
      setTimeout(done, 300);
    });
  }

  return video;
}

async function seekVideoFrame(video: HTMLVideoElement, targetSec: number): Promise<void> {
  const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : targetSec;
  const clamped = Math.max(0, Math.min(Math.max(0, duration - 0.01), targetSec));
  if (Math.abs(video.currentTime - clamped) < 0.008) return;

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      video.removeEventListener('seeked', finish);
      resolve();
    };
    video.addEventListener('seeked', finish, { once: true });
    video.currentTime = clamped;
    setTimeout(finish, 120);
  });
}

/**
 * Builds time-shifted mono PCM audio.
 * When `audioDelayMs > 0`, the trailing `audioDelayMs` of `sourcePcm` (ambient room noise
 * captured at the end of the recording) fills the opening `0 .. delaySamples` window with a
 * smooth 20 ms crossfade at the seam so ambient noise remains continuous from t=0.
 */
export function buildTimeShiftedPcm(
  sourcePcm: Float32Array,
  sampleRate: number,
  audioDelayMs: number,
  audioTrimStartMs: number,
  outputDurationMs: number,
): Float32Array {
  const outSamples = Math.max(1, Math.round((outputDurationMs / 1000) * sampleRate));
  const out = new Float32Array(outSamples);
  if (sourcePcm.length === 0) return out;

  const rawDelaySamples = Math.max(0, Math.round((audioDelayMs / 1000) * sampleRate));
  const delaySamples = Math.min(rawDelaySamples, outSamples);
  const trimSamples = Math.max(0, Math.round((audioTrimStartMs / 1000) * sampleRate));

  if (delaySamples > 0) {
    const tailAvailable = Math.min(delaySamples, sourcePcm.length);
    const tailStart = sourcePcm.length - tailAvailable;
    for (let i = 0; i < delaySamples; i++) {
      out[i] = sourcePcm[tailStart + (i % tailAvailable)];
    }
  }

  const copyCount = Math.min(
    Math.max(0, outSamples - delaySamples),
    Math.max(0, sourcePcm.length - trimSamples),
  );
  for (let i = 0; i < copyCount; i++) {
    out[delaySamples + i] = sourcePcm[trimSamples + i];
  }

  if (delaySamples > 0 && copyCount > 0) {
    const fadeLen = Math.min(Math.round(0.02 * sampleRate), delaySamples, copyCount);
    const tailEndSample = sourcePcm[sourcePcm.length - 1];
    for (let i = 0; i < fadeLen; i++) {
      const alpha = (i + 1) / (fadeLen + 1);
      const bodyVal = out[delaySamples + i];
      out[delaySamples + i] = tailEndSample * (1 - alpha) + bodyVal * alpha;
    }
  }

  return out;
}

function resampleMono(
  rawChannel: Float32Array,
  srcRate: number,
  dstRate: number,
): Float32Array {
  if (srcRate === dstRate) return rawChannel;
  const ratio = dstRate / srcRate;
  const newLen = Math.max(1, Math.round(rawChannel.length * ratio));
  const out = new Float32Array(newLen);
  for (let i = 0; i < newLen; i++) {
    const srcIdx = Math.min(rawChannel.length - 1, Math.floor(i / ratio));
    out[i] = rawChannel[srcIdx];
  }
  return out;
}

// Use the channel with the strongest sustained signal. Some captures have
// speech only on one channel; blindly picking channel zero discards it.
export function strongestAudioChannel(buffer: Pick<AudioBuffer, 'numberOfChannels' | 'getChannelData'>): Float32Array {
  let best = new Float32Array(0) as Float32Array;
  let bestScore = -1;
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const samples = buffer.getChannelData(channel);
    let score = 0;
    for (const sample of samples) {
      if (Number.isFinite(sample)) score += sample * sample;
    }
    score /= Math.max(1, samples.length);
    if (score > bestScore) {
      best = samples;
      bestScore = score;
    }
  }
  return best;
}

// Ignore tiny decoder noise and isolated spikes, without gating quiet speech.
export function hasRecordedAudio(samples: Float32Array): boolean {
  let nonSilent = 0;
  for (const sample of samples) {
    if (Number.isFinite(sample) && Math.abs(sample) >= 0.0001 && ++nonSilent >= 16) return true;
  }
  return false;
}

function requireAudio(samples: Float32Array, error: string): Float32Array {
  if (!hasRecordedAudio(samples)) throw new Error(error);
  return samples;
}

async function verifyExportAudio(blob: Blob): Promise<void> {
  let decoded: Awaited<ReturnType<typeof decodeAudioBlob>>;
  try {
    decoded = await decodeAudioBlob(blob);
  } catch {
    throw new Error('Could not read audio in the exported clip.');
  }
  requireAudio(strongestAudioChannel(decoded.audioBuffer), 'The export contained no audible audio.');
}

async function decodeRecordedAudio(options: CompositeOptions) {
  try {
    return await decodeAudioBlob(options.pictureBlob);
  } catch (err) {
    if (options.soundBlob) {
      return await decodeAudioBlob(options.soundBlob);
    }
    throw err;
  }
}

async function composeWithWebCodecs(
  options: CompositeOptions,
  audioCfg: { sampleRate: number; numberOfChannels: number },
): Promise<CompositeResult> {
  const { width, height } = getTargetDimensions(options.orientation);
  const { audioBuffer, durationMs: decodedAudioMs } = await decodeRecordedAudio(options);
  const video = await loadVideoElement(options.pictureBlob);
  const videoUrl = video.src;
  video.style.cssText = 'position:fixed;left:-9999px;width:2px;height:2px;opacity:0;pointer-events:none;';
  document.body.appendChild(video);

  const actualVideoMs =
    Number.isFinite(video.duration) && video.duration > 0
      ? Math.round(video.duration * 1000)
      : options.pictureDurationMs;
  const actualSoundMs = Math.max(500, decodedAudioMs || options.soundDurationMs);

  const plan = computeAutoSyncPlan(
    actualSoundMs,
    actualVideoMs,
    options.audioShiftMs ?? TIMING_CONSTANTS.DEFAULT_AUDIO_SHIFT_MS,
  );
  const targetDurationMs = plan.outputDurationMs;

  try {
    const muxer = new Muxer({
      target: new ArrayBufferTarget(),
      video: {
        codec: 'avc',
        width,
        height,
      },
      audio: {
        codec: 'aac',
        numberOfChannels: audioCfg.numberOfChannels,
        sampleRate: audioCfg.sampleRate,
      },
      fastStart: 'in-memory',
      firstTimestampBehavior: 'offset',
    });

    let videoErr: unknown = null;
    let videoChunkCount = 0;
    const videoEncoder = new VideoEncoder({
      output: (chunk, meta) => {
        videoChunkCount += 1;
        muxer.addVideoChunk(chunk, meta);
      },
      error: (err) => {
        videoErr = err;
      },
    });

    videoEncoder.configure({
      codec: 'avc1.42E01F',
      width,
      height,
      bitrate: 3_500_000,
      framerate: 30,
      hardwareAcceleration: 'prefer-hardware',
    });

    let audioErr: unknown = null;
    let audioChunkCount = 0;
    const audioEncoder = new AudioEncoder({
      output: (chunk, meta) => {
        audioChunkCount += 1;
        muxer.addAudioChunk(chunk, meta);
      },
      error: (err) => {
        audioErr = err;
      },
    });

    audioEncoder.configure({
      codec: 'mp4a.40.2',
      sampleRate: audioCfg.sampleRate,
      numberOfChannels: audioCfg.numberOfChannels,
      bitrate: 128_000,
    });

    options.onProgress?.(0.15, 'Aligning audio offset…');
    const resampled = resampleMono(
      requireAudio(strongestAudioChannel(audioBuffer), 'No audible microphone signal in the original recording.'),
      audioBuffer.sampleRate,
      audioCfg.sampleRate,
    );

    const monoSamples = buildTimeShiftedPcm(
      resampled,
      audioCfg.sampleRate,
      plan.audioDelayMs,
      plan.audioTrimStartMs,
      targetDurationMs,
    );

    requireAudio(monoSamples, 'The offset left no audible audio in this clip.');
    const chunkSize = Math.round(audioCfg.sampleRate * 0.1);
    for (let offset = 0; offset < monoSamples.length; offset += chunkSize) {
      const length = Math.min(chunkSize, monoSamples.length - offset);
      const slice = monoSamples.slice(offset, offset + length);
      let planarData: Float32Array<ArrayBuffer>;
      if (audioCfg.numberOfChannels === 2) {
        planarData = new Float32Array(new ArrayBuffer(length * 2 * 4));
        planarData.set(slice, 0);
        planarData.set(slice, length);
      } else {
        planarData = new Float32Array(new ArrayBuffer(length * 4));
        planarData.set(slice);
      }

      const timestampUs = Math.round((offset / audioCfg.sampleRate) * 1_000_000);
      const audioData = new AudioData({
        format: 'f32-planar',
        sampleRate: audioCfg.sampleRate,
        numberOfFrames: length,
        numberOfChannels: audioCfg.numberOfChannels,
        timestamp: timestampUs,
        data: planarData,
      });
      audioEncoder.encode(audioData);
      audioData.close();
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Canvas 2D unavailable');

    const fps = 30;
    const frameIntervalUs = Math.round(1_000_000 / fps);
    const totalFrames = Math.max(1, Math.ceil((targetDurationMs / 1000) * fps));

    for (let f = 0; f < totalFrames; f++) {
      const tSec = f / fps;
      await seekVideoFrame(video, tSec);
      ctx.drawImage(video, 0, 0, width, height);

      const frame = new VideoFrame(canvas, {
        timestamp: f * frameIntervalUs,
        duration: frameIntervalUs,
      });
      videoEncoder.encode(frame, { keyFrame: f % 30 === 0 });
      frame.close();

      if (f % 10 === 0) {
        options.onProgress?.(0.25 + 0.68 * (f / totalFrames), 'Composing frames…');
      }
    }

    options.onProgress?.(0.95, 'Finalizing MP4…');
    await Promise.all([videoEncoder.flush(), audioEncoder.flush()]);
    videoEncoder.close();
    audioEncoder.close();

    if (videoErr || audioErr || videoChunkCount === 0 || audioChunkCount === 0) {
      throw new Error('WebCodecs failed to emit both A/V tracks');
    }

    muxer.finalize();

    const buffer = muxer.target.buffer;
    const blob = new Blob([buffer], { type: 'video/mp4' });
    if (blob.size < 1024) throw new Error('MP4 output empty');
    await verifyExportAudio(blob);

    return {
      blob,
      mimeType: 'video/mp4',
      fileName: `IMG_${Math.floor(1000 + Math.random() * 9000)}.mp4`,
      durationMs: targetDurationMs,
      width,
      height,
      pipeline: 'webcodecs-mp4',
    };
  } finally {
    video.remove();
    URL.revokeObjectURL(videoUrl);
  }
}

async function composeWithMediaRecorderFallback(
  options: CompositeOptions,
): Promise<CompositeResult> {
  const { width, height } = getTargetDimensions(options.orientation);
  const { audioBuffer, durationMs: decodedAudioMs } = await decodeRecordedAudio(options);
  const video = await loadVideoElement(options.pictureBlob);
  const videoUrl = video.src;
  video.style.cssText = 'position:fixed;left:-9999px;width:2px;height:2px;opacity:0;pointer-events:none;';
  document.body.appendChild(video);

  const actualVideoMs =
    Number.isFinite(video.duration) && video.duration > 0
      ? Math.round(video.duration * 1000)
      : options.pictureDurationMs;
  const actualSoundMs = Math.max(500, decodedAudioMs || options.soundDurationMs);

  const plan = computeAutoSyncPlan(
    actualSoundMs,
    actualVideoMs,
    options.audioShiftMs ?? TIMING_CONSTANTS.DEFAULT_AUDIO_SHIFT_MS,
  );
  const targetDurationMs = plan.outputDurationMs;

  const audioCtx = getUnlockedAudioContext();
  await ensureAudioContextRunning(audioCtx);

  try {
    const resampled = resampleMono(
      requireAudio(strongestAudioChannel(audioBuffer), 'No audible microphone signal in the original recording.'),
      audioBuffer.sampleRate,
      audioCtx.sampleRate,
    );
    const shiftedPcm = buildTimeShiftedPcm(
      resampled,
      audioCtx.sampleRate,
      plan.audioDelayMs,
      plan.audioTrimStartMs,
      targetDurationMs,
    );
    requireAudio(shiftedPcm, 'The offset left no audible audio in this clip.');
    const shiftedBuffer = audioCtx.createBuffer(1, shiftedPcm.length, audioCtx.sampleRate);
    shiftedBuffer.copyToChannel(new Float32Array(shiftedPcm), 0);

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Canvas unavailable');

    const dest = audioCtx.createMediaStreamDestination();
    const audioSource = audioCtx.createBufferSource();
    audioSource.buffer = shiftedBuffer;
    audioSource.connect(dest);

    const canvasStream = canvas.captureStream(30);
    const combinedStream = new MediaStream([
      ...canvasStream.getVideoTracks(),
      ...dest.stream.getAudioTracks(),
    ]);

    const mimeCandidates = [
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ];
    const mimeType =
      mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? 'video/webm';

    const recorder = new MediaRecorder(combinedStream, {
      mimeType,
      videoBitsPerSecond: 4_000_000,
      audioBitsPerSecond: 128_000,
    });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    const donePromise = new Promise<Blob>((resolve, reject) => {
      recorder.onstop = () => resolve(new Blob(chunks, { type: mimeType.split(';')[0] }));
      recorder.onerror = () => reject(new Error('Fallback composition recorder failed'));
    });

    // Start video playback first so frame 0 is actively decoding before starting recorder & audio
    video.currentTime = 0;
    await video.play();
    ctx.drawImage(video, 0, 0, width, height);

    let rafId = 0;
    const startPerf = performance.now();
    const drawFrame = () => {
      ctx.drawImage(video, 0, 0, width, height);
      const elapsed = performance.now() - startPerf;
      options.onProgress?.(
        Math.min(0.95, 0.1 + 0.85 * (elapsed / targetDurationMs)),
        'Composing A/V stream…',
      );
      if (elapsed < targetDurationMs) {
        rafId = requestAnimationFrame(drawFrame);
      }
    };

    // Start without timeslice so iOS Safari emits a clean non-fragmented MP4
    recorder.start();
    audioSource.start(0, 0, targetDurationMs / 1000);
    rafId = requestAnimationFrame(drawFrame);

    await new Promise<void>((resolve) => setTimeout(resolve, targetDurationMs));
    cancelAnimationFrame(rafId);
    video.pause();
    try {
      audioSource.stop();
    } catch {
      // already ended
    }
    recorder.stop();

    const blob = await donePromise;
    await verifyExportAudio(blob);
    const cleanMime = mimeType.split(';')[0];
    const ext = cleanMime.includes('mp4') ? 'mp4' : 'webm';

    return {
      blob,
      mimeType: cleanMime,
      fileName: `IMG_${Math.floor(1000 + Math.random() * 9000)}.${ext}`,
      durationMs: targetDurationMs,
      width,
      height,
      pipeline: 'mediarecorder-fallback',
    };
  } finally {
    video.remove();
    URL.revokeObjectURL(videoUrl);
  }
}

export async function composeEchoSyncClip(
  options: CompositeOptions,
): Promise<CompositeResult> {
  options.onProgress?.(0.05, 'Checking media tracks…');
  const { width, height } = getTargetDimensions(options.orientation);
  const audioCfg = await getWebCodecsMp4Config(width, height);

  if (audioCfg) {
    try {
      return await composeWithWebCodecs(options, audioCfg);
    } catch {
      // Graceful fallback to synchronized MediaRecorder stream
    }
  }

  return composeWithMediaRecorderFallback(options);
}
