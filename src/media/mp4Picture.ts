import { createFile, MultiBufferStream, MP4BoxBuffer, type Box, type Sample, type Track, type VisualSampleEntry } from 'mp4box';
import type { TransformationMatrix } from 'mp4-muxer';

export interface EncodedPicture {
  width: number;
  height: number;
  codec: string;
  rotation?: TransformationMatrix;
  durationMs: number;
  description: ArrayBuffer;
  samples: { data: Uint8Array; key: boolean; pts: number; duration: number; offset: number }[];
}

export interface EncodedAudioPacket {
  data: Uint8Array;
  durationUs: number;
}

export interface EncodedAudio {
  codec: string;
  sampleRate: number;
  numberOfChannels: number;
  description: ArrayBuffer;
  samples: EncodedAudioPacket[];
}

export interface EncodedMedia {
  picture: EncodedPicture;
  audio: EncodedAudio | null;
}

const IDENTITY_MP4_MATRIX = [65536, 0, 0, 0, 65536, 0, 0, 0, 1073741824] as const;

function hasSimpleEdits(track: Track): boolean {
  if (!track.edits || track.edits.length === 0) return true;
  if (track.edits.length > 1) return false;
  const edit = track.edits[0];
  return (
    edit.media_time === 0 &&
    edit.media_rate_integer === 1 &&
    edit.media_rate_fraction === 0
  );
}

function parseTrackRotation(rawMatrix: Track['matrix']): TransformationMatrix | undefined {
  const arr = Array.from(rawMatrix);
  if (arr.length !== 9) return undefined;
  const isIdentity = IDENTITY_MP4_MATRIX.every((v, i) => arr[i] === v);
  if (isIdentity) return undefined;
  const normalized = arr.map((v, i) =>
    i === 2 || i === 5 || i === 8 ? v / 1073741824 : v / 65536,
  );
  // Allow only clean orthogonal rotations so players don't receive skewed matrices
  const isOrthogonal =
    normalized[2] === 0 &&
    normalized[5] === 0 &&
    normalized[8] === 1 &&
    normalized.every((v) => v === 0 || v === 1 || v === -1);
  return isOrthogonal ? (normalized as TransformationMatrix) : undefined;
}

function extractAacDescription(sample: Sample): ArrayBuffer | undefined {
  type DescNode = { tag: number; data?: Uint8Array; descs?: DescNode[] };
  type EsdsLike = { esd?: { descs?: DescNode[] } };
  const esds = (sample.description as unknown as { esds?: EsdsLike } | undefined)?.esds;
  if (!esds?.esd) return undefined;
  const findDsi = (descs?: DescNode[]): Uint8Array | undefined => {
    if (!descs) return undefined;
    for (const d of descs) {
      if (d.tag === 5 && d.data && d.data.length > 0) return d.data;
      const nested = findDsi(d.descs);
      if (nested) return nested;
    }
    return undefined;
  };
  const dsi = findDsi(esds.esd.descs);
  return dsi ? new Uint8Array(dsi).buffer : undefined;
}

function buildEncodedPicture(video: Track, batches: Sample[]): EncodedPicture {
  if (!video.video || !batches.length || !batches[0].is_sync ||
      (video.nb_samples > 0 && batches.length < video.nb_samples)) {
    throw new Error('Could not copy the source video track.');
  }
  const first = batches[0];
  const config = (first.description as VisualSampleEntry).avcC;
  if (!config) throw new Error('Missing AVC configuration.');
  const stream = new MultiBufferStream();
  (config as unknown as Box).write(stream);
  const description = stream.buffer.slice(8);
  const samples = batches.map((sample, index) => {
    if (!sample.data || sample.timescale !== first.timescale || sample.description_index !== first.description_index ||
        sample.duration <= 0 || sample.cts < sample.dts || (index > 0 && sample.dts <= batches[index - 1].dts)) {
      throw new Error('Unsupported video packet timeline.');
    }
    const toMicros = (ticks: number) => Math.round((ticks * 1e6) / sample.timescale);
    return {
      data: sample.data,
      key: sample.is_sync,
      pts: toMicros(sample.cts - first.dts),
      duration: toMicros(sample.dts + sample.duration - first.dts) - toMicros(sample.dts - first.dts),
      offset: toMicros(sample.cts - first.dts) - toMicros(sample.dts - first.dts),
    };
  });
  let endUs = 0;
  for (const sample of samples) endUs = Math.max(endUs, sample.pts + sample.duration);
  const rotation = parseTrackRotation(video.matrix);
  return {
    width: video.video.width,
    height: video.video.height,
    codec: video.codec,
    ...(rotation ? { rotation } : {}),
    durationMs: Math.round(endUs / 1000),
    description,
    samples,
  };
}

function tryBuildEncodedAudio(audio: Track | undefined, batches: Sample[]): EncodedAudio | null {
  if (!audio?.audio || !batches.length) return null;
  if (!audio.codec.startsWith('mp4a.40.') || !hasSimpleEdits(audio)) return null;
  if (audio.nb_samples > 0 && batches.length < audio.nb_samples) return null;

  const first = batches[0];
  const description = extractAacDescription(first);
  if (!description || description.byteLength === 0) return null;

  const sampleRate = audio.audio.sample_rate;
  const numberOfChannels = audio.audio.channel_count;
  if (!sampleRate || !numberOfChannels) return null;

  const packets: EncodedAudioPacket[] = [];
  for (let i = 0; i < batches.length; i++) {
    const sample = batches[i];
    if (!sample.data || sample.timescale !== first.timescale ||
        sample.description_index !== first.description_index ||
        sample.duration <= 0 || (i > 0 && sample.dts <= batches[i - 1].dts)) {
      return null;
    }
    const toMicros = (ticks: number) => Math.round((ticks * 1e6) / sample.timescale);
    const durationUs =
      toMicros(sample.dts + sample.duration - first.dts) -
      toMicros(sample.dts - first.dts);
    if (durationUs <= 0) return null;
    packets.push({ data: sample.data, durationUs });
  }

  return {
    codec: audio.codec,
    sampleRate,
    numberOfChannels,
    description,
    samples: packets,
  };
}

/** Extract already-encoded AVC video packets (and AAC audio packets when compatible) in one pass. */
export function readEncodedMedia(bytes: ArrayBuffer): EncodedMedia {
  const file = createFile();
  let videoTrack: Track | undefined;
  let audioTrack: Track | undefined;
  const vBatches: Sample[] = [];
  const aBatches: Sample[] = [];
  let failure = '';
  file.onError = (_module, message) => { failure = message; };
  file.onReady = (movie) => {
    const video = movie.videoTracks[0];
    if (movie.videoTracks.length !== 1 || !video?.video || !video.codec.startsWith('avc1.')) return;
    if (!hasSimpleEdits(video)) return;
    const isIdentity = Array.from(video.matrix).every((value, i) => value === IDENTITY_MP4_MATRIX[i]);
    if (!isIdentity && !parseTrackRotation(video.matrix)) return;
    videoTrack = video;
    file.setExtractionOptions(video.id, undefined, { nbSamples: 500 });

    const audio = movie.audioTracks.length === 1 ? movie.audioTracks[0] : undefined;
    if (audio && audio.codec.startsWith('mp4a.40.') && hasSimpleEdits(audio)) {
      audioTrack = audio;
      file.setExtractionOptions(audio.id, undefined, { nbSamples: 500 });
    }
    file.start();
  };
  file.onSamples = (trackId, _user, samples) => {
    if (videoTrack && trackId === videoTrack.id) {
      for (const sample of samples) vBatches.push(sample);
    } else if (audioTrack && trackId === audioTrack.id) {
      for (const sample of samples) aBatches.push(sample);
    }
  };
  file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(bytes, 0));
  file.flush();
  if (failure || !videoTrack) {
    throw new Error('Could not copy the source video track.');
  }

  const picture = buildEncodedPicture(videoTrack, vBatches);
  const audio = tryBuildEncodedAudio(audioTrack, aBatches);
  return { picture, audio };
}

/** Extract already-encoded AVC packets. Unfamiliar layouts use the render fallback. */
export function readEncodedPicture(bytes: ArrayBuffer): EncodedPicture {
  return readEncodedMedia(bytes).picture;
}
