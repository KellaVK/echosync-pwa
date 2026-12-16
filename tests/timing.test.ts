import { describe, expect, it } from 'vitest';
import {
  TIMING_CONSTANTS,
  buildCueSchedule,
  computeAutoSyncPlan,
  createRehearsalSchedule,
  formatTimeDetailed,
  formatTimeMMSS,
  getActiveCueSnapshot,
  validateMarkers,
} from '../src/core/timing';
import type { AnswerMarker } from '../src/core/types';

describe('EchoSync Timing & Choreography Engine', () => {
  it('validates 2 to 5 properly spaced markers with assigned values', () => {
    const markers: AnswerMarker[] = [
      { id: '1', timeMs: 4000, value: 3 },
      { id: '2', timeMs: 7000, value: 5 },
    ];
    const result = validateMarkers(markers, 10000);
    expect(result.valid).toBe(true);
    expect(result.issues).toHaveLength(0);
  });

  it('rejects fewer than 2 markers, more than 5 markers, or missing values', () => {
    const tooFew = validateMarkers([{ id: '1', timeMs: 4000, value: 2 }], 10000);
    expect(tooFew.valid).toBe(false);
    expect(tooFew.issues.some((i) => i.code === 'count_low')).toBe(true);

    const tooMany = validateMarkers(
      [
        { id: '1', timeMs: 2000, value: 1 },
        { id: '2', timeMs: 4000, value: 2 },
        { id: '3', timeMs: 6000, value: 3 },
        { id: '4', timeMs: 8000, value: 4 },
        { id: '5', timeMs: 10000, value: 5 },
        { id: '6', timeMs: 12000, value: 1 },
      ],
      14000,
    );
    expect(tooMany.valid).toBe(false);
    expect(tooMany.issues.some((i) => i.code === 'count_high')).toBe(true);

    const missingVal = validateMarkers(
      [
        { id: '1', timeMs: 3000, value: 2 },
        { id: '2', timeMs: 6000, value: null },
      ],
      9000,
    );
    expect(missingVal.valid).toBe(false);
    expect(missingVal.issues.some((i) => i.code === 'missing_value')).toBe(true);
  });

  it('enforces first >= 1.50s, spacing >= 1.60s, and last <= T - 1.00s', () => {
    const early = validateMarkers(
      [
        { id: '1', timeMs: 1200, value: 1 },
        { id: '2', timeMs: 4000, value: 3 },
      ],
      8000,
    );
    expect(early.issues.some((i) => i.code === 'first_too_early')).toBe(true);

    const close = validateMarkers(
      [
        { id: '1', timeMs: 3000, value: 1 },
        { id: '2', timeMs: 4400, value: 3 },
      ],
      8000,
    );
    expect(close.issues.some((i) => i.code === 'spacing_too_close')).toBe(true);

    const late = validateMarkers(
      [
        { id: '1', timeMs: 3000, value: 1 },
        { id: '2', timeMs: 7300, value: 3 },
      ],
      8000,
    );
    expect(late.issues.some((i) => i.code === 'last_too_late')).toBe(true);
  });

  it('builds proposal example cue schedule: 04.00s -> cue 02.90s, target 03.25s, hold 04.50s', () => {
    const schedule = buildCueSchedule(
      [
        { id: 'a', timeMs: 4000, value: 3 },
        { id: 'b', timeMs: 7000, value: 5 },
      ],
      9000,
    );
    expect(schedule.captureDeadlineMs).toBe(9000 + TIMING_CONSTANTS.CAPTURE_TAIL_MS);
    expect(schedule.events[0]).toMatchObject({
      roundIndex: 1,
      value: 3,
      cueMs: 2900,
      targetPoseMs: 3250,
      answerMs: 4000,
      holdUntilMs: 4500,
    });
    expect(schedule.events[1]).toMatchObject({
      roundIndex: 2,
      value: 5,
      cueMs: 5900,
      targetPoseMs: 6250,
      answerMs: 7000,
      holdUntilMs: 7500,
    });
  });

  it('computes active cue phase transitions across rest, move, hold, and tail', () => {
    const { schedule } = createRehearsalSchedule();
    expect(getActiveCueSnapshot(schedule, 500).phase).toBe('rest');
    const moveSnap = getActiveCueSnapshot(schedule, 2600);
    expect(moveSnap.phase).toBe('move');
    expect(moveSnap.displayLabel).toBe('SHOW 3');
    const holdSnap = getActiveCueSnapshot(schedule, 3200);
    expect(holdSnap.phase).toBe('hold');
    expect(getActiveCueSnapshot(schedule, 12100).phase).toBe('tail');
  });

  it('formats mm:ss and mm:ss.cc accurately', () => {
    expect(formatTimeMMSS(4720)).toBe('00:04');
    expect(formatTimeDetailed(4720)).toBe('00:04.72');
  });

  it('computes automatic audio time-shift alignment with zero marker inputs', () => {
    const pos = computeAutoSyncPlan(8000, 9500, 1500);
    expect(pos).toEqual({
      audioDelayMs: 1500,
      audioTrimStartMs: 0,
      outputDurationMs: 9500,
    });

    const neg = computeAutoSyncPlan(8000, 8000, -1200);
    expect(neg).toEqual({
      audioDelayMs: 0,
      audioTrimStartMs: 1200,
      outputDurationMs: 6800,
    });
  });
});
