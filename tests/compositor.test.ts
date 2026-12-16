import { describe, expect, it } from 'vitest';
import { buildTimeShiftedPcm, remuxMp4WithRotatedAudio, rotateAudioPackets } from '../src/media/compositor';
import type { EncodedAudio, EncodedAudioPacket, EncodedPicture } from '../src/media/mp4Picture';

describe('Audio Tail-Fill Ambient Shift', () => {
  it('fills the leading shift window with the trailing ambient samples from the end of the recording', () => {
    // 10 samples at 10 Hz => 1000 ms total
    const source = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    // Shift by +300 ms => delaySamples = 3
    // Expected: opening 3 samples come from tail [8, 9, 10], followed by [1, 2, 3, 4, 5, 6, 7]
    const out = buildTimeShiftedPcm(source, 10, 300, 0, 1000);

    expect(out.length).toBe(10);
    expect(out[0]).toBeCloseTo(8);
    expect(out[1]).toBeCloseTo(9);
    expect(out[2]).toBeCloseTo(10);
    // Seam sample 3 has tiny 20ms crossfade (at 10 Hz, fadeLen = 0 so exact)
    expect(out[3]).toBeCloseTo(1);
    expect(out[9]).toBeCloseTo(7);
  });

  it('crossfades smoothly across the seam at realistic 48kHz sample rate with zero dead silence', () => {
    const sampleRate = 48000;
    const source = new Float32Array(sampleRate * 4); // 4 seconds
    // Put distinct ambient floor 0.05 in tail (last 1.5s) and 0.25 at start
    for (let i = 0; i < source.length; i++) {
      source[i] = i >= sampleRate * 2.5 ? 0.05 : 0.25;
    }

    const out = buildTimeShiftedPcm(source, sampleRate, 1500, 0, 4000);
    const delaySamples = Math.round(1.5 * sampleRate);

    // Leading 1.5s is filled with 0.05 ambient floor, never 0.0 dead silence
    expect(out[0]).toBeCloseTo(0.05, 5);
    expect(out[delaySamples - 1]).toBeCloseTo(0.05, 5);

    // Crossfade transition moves smoothly from ~0.05 toward 0.25
    expect(out[delaySamples]).toBeGreaterThan(0.05);
    expect(out[delaySamples]).toBeLessThan(0.25);
    expect(out[delaySamples + 1000]).toBeCloseTo(0.25, 5);
  });

  it('supports negative offset by trimming the start without inserting silence', () => {
    const source = new Float32Array([10, 20, 30, 40, 50]);
    const out = buildTimeShiftedPcm(source, 10, 0, 200, 300);
    expect(Array.from(out)).toEqual([30, 40, 50]);
  });

  it('rotates encoded AAC packets by cutting the last 1.5s and tacking them to the front', () => {
    // 10 packets x 500 ms = 5000 ms
    const packets: EncodedAudioPacket[] = Array.from({ length: 10 }, (_, idx) => ({
      data: new Uint8Array([idx + 1]),
      durationUs: 500_000,
    }));

    const rotated = rotateAudioPackets(packets, 1500);
    expect(rotated.map((p) => p.data[0])).toEqual([8, 9, 10, 1, 2, 3, 4, 5, 6, 7]);

    const trimmedNeg = rotateAudioPackets(packets, -1000);
    expect(trimmedNeg.map((p) => p.data[0])).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);

    const unchanged = rotateAudioPackets(packets, 0);
    expect(unchanged.map((p) => p.data[0])).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('remuxes raw H.264 and rotated AAC packets into an MP4 sub-second without re-encoding', () => {
    const picture: EncodedPicture = {
      width: 640,
      height: 480,
      codec: 'avc1.42001f',
      durationMs: 2000,
      description: new Uint8Array([1, 66, 0, 31, 255, 225, 0, 4, 103, 66, 0, 31, 1, 0, 2, 104, 206]).buffer,
      samples: [
        { data: new Uint8Array([0, 0, 0, 2, 101, 1]), key: true, pts: 0, duration: 1_000_000, offset: 0 },
        { data: new Uint8Array([0, 0, 0, 2, 65, 2]), key: false, pts: 1_000_000, duration: 1_000_000, offset: 0 },
      ],
    };
    const audio: EncodedAudio = {
      codec: 'mp4a.40.2',
      sampleRate: 48000,
      numberOfChannels: 2,
      description: new Uint8Array([0x11, 0x90]).buffer,
      samples: Array.from({ length: 4 }, (_, i) => ({
        data: new Uint8Array([0x21, i + 1, 0x00]),
        durationUs: 500_000,
      })),
    };

    const mp4Buf = remuxMp4WithRotatedAudio(picture, audio, 1500);
    expect(mp4Buf.byteLength).toBeGreaterThan(256);
    const bytes = new Uint8Array(mp4Buf);
    // Standard MP4 ftyp header at offset 4
    expect(String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7])).toBe('ftyp');
  });
});
