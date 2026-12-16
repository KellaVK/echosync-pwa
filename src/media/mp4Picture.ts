import { createFile, MultiBufferStream, MP4BoxBuffer, type Sample, type Track, type VisualSampleEntry } from 'mp4box';

export interface EncodedPicture {
  width: number;
  height: number;
  codec: string;
  durationMs: number;
  description: ArrayBuffer;
  samples: { data: Uint8Array; key: boolean; pts: number; duration: number; offset: number }[];
}

/** Extract already-encoded AVC packets. Unfamiliar layouts use the render fallback. */
export function readEncodedPicture(bytes: ArrayBuffer): EncodedPicture {
  const file = createFile();
  let track: Track | undefined;
  const batches: Sample[] = [];
  let failure = '';
  file.onError = (_module, message) => { failure = message; };
  file.onReady = (movie) => {
    const video = movie.videoTracks[0];
    if (movie.videoTracks.length !== 1 || !video?.video || !video.codec.startsWith('avc1.')) return;
    if (video.edits?.some((edit) => edit.media_time !== 0 || edit.media_rate_integer !== 1 || edit.media_rate_fraction !== 0) ||
        (video.edits?.length ?? 0) > 1) return;
    if (Array.from(video.matrix).some((value, i) => value !== [65536, 0, 0, 0, 65536, 0, 0, 0, 1073741824][i])) return;
    track = video;
    file.setExtractionOptions(video.id, undefined, { nbSamples: 100 });
    file.start();
  };
  file.onSamples = (_id, _user, samples) => {
    for (const sample of samples) batches.push(sample);
  };
  file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(bytes, 0));
  file.flush();
  if (failure || !track?.video || !batches.length || !batches[0].is_sync ||
      (track.nb_samples > 0 && batches.length < track.nb_samples)) {
    throw new Error('Could not copy the source video track.');
  }
  const first = batches[0];
  const config = (first.description as VisualSampleEntry).avcC;
  if (!config) throw new Error('Missing AVC configuration.');
  const stream = new MultiBufferStream();
  config.write(stream);
  const description = stream.buffer.slice(8);
  const samples = batches.map((sample, index) => {
    if (!sample.data || sample.timescale !== first.timescale || sample.description_index !== first.description_index ||
        sample.duration <= 0 || sample.cts < sample.dts || (index > 0 && sample.dts <= batches[index - 1].dts)) {
      throw new Error('Unsupported video packet timeline.');
    }
    const toMicros = (ticks: number) => Math.round(ticks * 1e6 / sample.timescale);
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
  return { width: track.video.width, height: track.video.height, codec: track.codec, durationMs: Math.round(endUs / 1000), description, samples };
}
