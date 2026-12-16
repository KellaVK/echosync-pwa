import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import { TIMING_CONSTANTS, computePicturePreservingPlan } from '../core/timing';
import type { Orientation } from '../core/types';
import { ensureAudioContextRunning, getUnlockedAudioContext } from './audioContext';
import { decodeAudioBlob } from './audioEngine';
import { getTargetDimensions } from './cameraEngine';
import type { EncodedAudio, EncodedAudioPacket, EncodedMedia, EncodedPicture } from './mp4Picture';

export interface CompositeResult {
  blob: Blob;
  mimeType: string;
  fileName: string;
  durationMs: number;
  width: number;
  height: number;
  pipeline: 'mp4-audio-only' | 'webcodecs-mp4' | 'mediarecorder-fallback';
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


// Pick the quietest usable stretch, avoiding digital silence and avoiding
// copying a clearly voiced stretch if no room tone is reasonably available.
function findRoomTone(source: Float32Array, sampleRate: number): Float32Array {
  const window = Math.min(source.length, Math.max(1, Math.round(0.18 * sampleRate)));
  if (window < Math.round(0.06 * sampleRate)) return new Float32Array(0);
  const last = source.length - window;
  const hop = Math.max(1, Math.floor(window / 2));
  let bestStart = -1;
  let best = Infinity;
  let loudest = 0;
  for (let start = 0; ; start = Math.min(last, start + hop)) {
    let sum = 0;
    let peak = 0;
    let audibleCount = 0;
    for (let k = 0; k < window; k++) {
      const x = Math.abs(source[start + k]);
      sum += x * x;
      peak = Math.max(peak, x);
      if (x >= 0.0001) audibleCount++;
    }
    const rms = Math.sqrt(sum / window);
    loudest = Math.max(loudest, rms);
    if (rms >= 0.0001 && audibleCount >= window * 0.6 &&
        peak < Math.max(0.003, rms * 9) && rms < best) {
      best = rms;
      bestStart = start;
    }
    if (start === last) break;
  }
  return bestStart >= 0 && best <= Math.max(0.008, loudest * 0.25)
    ? source.subarray(bestStart, bestStart + window)
    : new Float32Array(0);
}

export function buildShiftedAudioWithRoomTone(
  source: Float32Array, sampleRate: number, delayMs: number, trimMs: number, outputMs: number,
): Float32Array {
  const output = new Float32Array(Math.max(1, Math.round(outputMs * sampleRate / 1000)));
  const start = Math.min(output.length, Math.max(0, Math.round(delayMs * sampleRate / 1000)));
  const trim = Math.max(0, Math.round(trimMs * sampleRate / 1000));
  const count = Math.min(output.length - start, Math.max(0, source.length - trim));
  if (count > 0) output.set(source.subarray(trim, trim + count), start);
  const end = start + count;
  if (start === 0 && end === output.length) return output;
  const tone = findRoomTone(source, sampleRate);
  if (!tone.length || count === 0) return output;

  const fade = Math.min(Math.round(0.015 * sampleRate), Math.floor(tone.length / 4));
  const cycle = tone.length - fade;
  const getTone = (i: number) => {
    const pos = i % cycle;
    if (i < cycle || pos >= fade) return tone[pos];
    const mix = pos / fade;
    return tone[cycle + pos] * (1 - mix) + tone[pos] * mix;
  };
  for (let i = 0; i < start; i++) output[i] = getTone(i);
  for (let i = end; i < output.length; i++) output[i] = getTone(i - end);

  // Blend only in the inserted samples; the shifted take stays sample-exact.
  for (let i = 0, n = Math.min(fade, start); i < n; i++) {
    const weight = (i + 1) / n;
    const j = start - n + i;
    output[j] = output[j] * (1 - weight) + output[start] * weight;
  }
  for (let i = 0, n = Math.min(fade, output.length - end); i < n; i++) {
    const weight = (i + 1) / n;
    output[end + i] = output[end + i] * weight + output[end - 1] * (1 - weight);
  }
  return output;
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

/**
 * Cuts the trailing `shiftMs` of encoded AAC packets off the end and tacks them onto the front
 * (when `shiftMs > 0`), or trims the leading `|shiftMs|` packets (when `shiftMs < 0`).
 */
export function rotateAudioPackets(
  packets: readonly EncodedAudioPacket[],
  shiftMs: number,
): EncodedAudioPacket[] {
  if (packets.length === 0 || shiftMs === 0) return [...packets];
  const shiftUs = Math.round(Math.abs(shiftMs) * 1000);

  if (shiftMs > 0) {
    let tailUs = 0;
    let cutIdx = packets.length;
    while (cutIdx > 1 && tailUs < shiftUs) {
      cutIdx -= 1;
      tailUs += packets[cutIdx].durationUs;
    }
    return [...packets.slice(cutIdx), ...packets.slice(0, cutIdx)];
  }

  let headUs = 0;
  let trimIdx = 0;
  while (trimIdx < packets.length - 1 && headUs < shiftUs) {
    headUs += packets[trimIdx].durationUs;
    trimIdx += 1;
  }
  return packets.slice(trimIdx);
}

function appendRawVideoToMuxer(muxer: Muxer<ArrayBufferTarget>, picture: EncodedPicture): number {
  let count = 0;
  for (const [i, sample] of picture.samples.entries()) {
    muxer.addVideoChunkRaw(
      sample.data,
      sample.key ? 'key' : 'delta',
      sample.pts,
      sample.duration,
      i === 0
        ? {
            decoderConfig: {
              codec: picture.codec,
              codedWidth: picture.width,
              codedHeight: picture.height,
              description: picture.description,
            },
          }
        : undefined,
      sample.offset,
    );
    count += 1;
  }
  return count;
}

const SILENT_EXPORT_ERROR = 'The export contained no audible audio.';

async function verifyExportAudio(blob: Blob): Promise<void> {
  let decoded: Awaited<ReturnType<typeof decodeAudioBlob>>;
  try {
    decoded = await decodeAudioBlob(blob);
  } catch {
    throw new Error('Could not read audio in the exported clip.');
  }
  requireAudio(strongestAudioChannel(decoded.audioBuffer), SILENT_EXPORT_ERROR);
}

/**
 * Pure zero-reencode MP4 remux: preserves original H.264 video packets and moves the trailing
 * `shiftMs` of AAC packets to the front without decoding or re-encoding either stream.
 */
export function remuxMp4WithRotatedAudio(
  picture: EncodedPicture,
  audio: EncodedAudio,
  shiftMs: number,
): ArrayBuffer {
  const rotated = rotateAudioPackets(audio.samples, shiftMs);
  if (rotated.length === 0) {
    throw new Error('The offset left no audio packets in this clip.');
  }

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: {
      codec: 'avc',
      width: picture.width,
      height: picture.height,
      ...(picture.rotation ? { rotation: picture.rotation } : {}),
    },
    audio: {
      codec: 'aac',
      numberOfChannels: audio.numberOfChannels,
      sampleRate: audio.sampleRate,
    },
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });

  appendRawVideoToMuxer(muxer, picture);

  let audioTsUs = 0;
  for (let i = 0; i < rotated.length; i++) {
    const packet = rotated[i];
    muxer.addAudioChunkRaw(
      packet.data,
      'key',
      audioTsUs,
      packet.durationUs,
      i === 0
        ? {
            decoderConfig: {
              codec: audio.codec,
              sampleRate: audio.sampleRate,
              numberOfChannels: audio.numberOfChannels,
              description: audio.description,
            },
          }
        : undefined,
    );
    audioTsUs += packet.durationUs;
  }

  muxer.finalize();
  return muxer.target.buffer;
}

async function composeWithRawMp4Remux(
  options: CompositeOptions,
  media: EncodedMedia,
): Promise<CompositeResult> {
  if (!media.audio || media.audio.samples.length === 0) {
    throw new Error('No copyable AAC audio track in MP4.');
  }
  const shiftMs = options.audioShiftMs ?? TIMING_CONSTANTS.DEFAULT_AUDIO_SHIFT_MS;
  const totalAudioUs = media.audio.samples.reduce((sum, p) => sum + p.durationUs, 0);
  if (totalAudioUs <= Math.abs(shiftMs) * 1000 + 100_000) {
    throw new Error('Clip shorter than requested shift; use sample-level PCM shift.');
  }

  options.onProgress?.(0.35, 'Reattaching shifted audio…');
  const buffer = remuxMp4WithRotatedAudio(media.picture, media.audio, shiftMs);
  const blob = new Blob([buffer], { type: 'video/mp4' });
  if (blob.size < 1024) throw new Error('MP4 output empty');

  options.onProgress?.(0.85, 'Verifying audio track…');
  await verifyExportAudio(blob);

  return {
    blob,
    mimeType: 'video/mp4',
    fileName: `IMG_${Math.floor(1000 + Math.random() * 9000)}.mp4`,
    durationMs: media.picture.durationMs || options.pictureDurationMs,
    width: media.picture.width,
    height: media.picture.height,
    pipeline: 'mp4-audio-only',
  };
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
  picture?: EncodedPicture,
): Promise<CompositeResult> {
  const { width, height } = picture ?? getTargetDimensions(options.orientation);
  const { audioBuffer } = await decodeRecordedAudio(options);
  const video = picture ? null : await loadVideoElement(options.pictureBlob);
  if (video) {
    video.style.cssText = 'position:fixed;left:-9999px;width:2px;height:2px;opacity:0;pointer-events:none;';
    document.body.appendChild(video);
  }

  const actualVideoMs =
    picture?.durationMs ?? (video && Number.isFinite(video.duration) && video.duration > 0
      ? Math.round(video.duration * 1000)
      : options.pictureDurationMs);
  const plan = computePicturePreservingPlan(
    actualVideoMs,
    options.audioShiftMs ?? TIMING_CONSTANTS.DEFAULT_AUDIO_SHIFT_MS,
  );
  const targetDurationMs = plan.outputDurationMs;

  let videoEncoder: VideoEncoder | undefined;
  let audioEncoder: AudioEncoder | undefined;
  try {
    const muxer = new Muxer({
      target: new ArrayBufferTarget(),
      video: {
        codec: 'avc',
        width,
        height,
        ...(picture?.rotation ? { rotation: picture.rotation } : {}),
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
    let audioErr: unknown = null;
    let audioChunkCount = 0;
    audioEncoder = new AudioEncoder({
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

    if (picture) {
      options.onProgress?.(0.6, 'Keeping original video…');
      videoChunkCount += appendRawVideoToMuxer(muxer, picture);
    } else {
      if (!video) throw new Error('Video required for frame rendering.');
      videoEncoder = new VideoEncoder({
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
    }

    options.onProgress?.(0.95, 'Finalizing MP4…');
    await Promise.all([videoEncoder?.flush(), audioEncoder.flush()]);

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
      pipeline: picture ? 'mp4-audio-only' : 'webcodecs-mp4',
    };
  } finally {
    if (videoEncoder && videoEncoder.state !== 'closed') videoEncoder.close();
    if (audioEncoder && audioEncoder.state !== 'closed') audioEncoder.close();
    if (video) {
      video.remove();
      URL.revokeObjectURL(video.src);
    }
  }
}

async function composeWithMediaRecorderFallback(
  options: CompositeOptions,
): Promise<CompositeResult> {
  const { width, height } = getTargetDimensions(options.orientation);
  const { audioBuffer } = await decodeRecordedAudio(options);
  const video = await loadVideoElement(options.pictureBlob);
  const videoUrl = video.src;
  video.style.cssText = 'position:fixed;left:-9999px;width:2px;height:2px;opacity:0;pointer-events:none;';
  document.body.appendChild(video);

  const actualVideoMs =
    Number.isFinite(video.duration) && video.duration > 0
      ? Math.round(video.duration * 1000)
      : options.pictureDurationMs;
  const plan = computePicturePreservingPlan(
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

async function looksLikeMp4(blob: Blob): Promise<boolean> {
  if (blob.type.includes('mp4')) return true;
  if (blob.size < 12) return false;
  const head = new Uint8Array(await blob.slice(4, 8).arrayBuffer());
  return head[0] === 0x66 && head[1] === 0x74 && head[2] === 0x79 && head[3] === 0x70;
}

export async function composeEchoSyncClip(
  options: CompositeOptions,
): Promise<CompositeResult> {
  options.onProgress?.(0.05, 'Checking media tracks…');
  if (options.pictureBlob.size <= 64 * 1024 * 1024 && await looksLikeMp4(options.pictureBlob)) {
    try {
      const { readEncodedMedia } = await import('./mp4Picture');
      const media = readEncodedMedia(await options.pictureBlob.arrayBuffer());
      try {
        return await composeWithRawMp4Remux(options, media);
      } catch (remuxErr) {
        if (remuxErr instanceof Error && remuxErr.message === SILENT_EXPORT_ERROR) {
          throw new Error('No audible microphone signal in the original recording.');
        }
        const audioOnlyCfg = await pickAudioEncoderConfig();
        if (audioOnlyCfg) {
          return await composeWithWebCodecs(options, audioOnlyCfg, media.picture);
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'No audible microphone signal in the original recording.') {
        throw err;
      }
      // Fall back to full compositor for non-copyable MP4 layouts
    }
  }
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
