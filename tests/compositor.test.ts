import { describe, expect, it } from 'vitest';
import { buildTimeShiftedPcm } from '../src/media/compositor';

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
});
