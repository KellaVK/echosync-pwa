import type {
  AnswerMarker,
  CueEvent,
  FingerValue,
  ValidationIssue,
  ValidationResult,
} from './types';

export const TIMING_CONSTANTS = {
  MIN_MARKERS: 2,
  MAX_MARKERS: 5,
  FIRST_MARKER_MIN_MS: 1500,
  LAST_MARKER_TAIL_MARGIN_MS: 1000,
  MIN_MARKER_SPACING_MS: 1600,
  POSE_LEAD_MS: 750,
  CUE_ADVANCE_MS: 350,
  POSE_HOLD_AFTER_MS: 500,
  CAPTURE_TAIL_MS: 500,
  NUDGE_STEP_MS: 50,
  FRAME_DURATION_30FPS_MS: 1000 / 30,
  COUNTDOWN_SECONDS: 3,
  DEFAULT_AUDIO_SHIFT_MS: 1500,
} as const;

export interface AutoSyncPlan {
  audioDelayMs: number;
  audioTrimStartMs: number;
  outputDurationMs: number;
}

/**
 * Computes deterministic A/V alignment from Pass 1 (audio), Pass 2 (video),
 * and the configured fixed audio time offset (`audioShiftMs`).
 *
 * - Positive `audioShiftMs` delays audio by `audioShiftMs` relative to video t=0,
 *   so hand reactions recorded after hearing a guess appear *before* the guess on playback.
 * - Negative `audioShiftMs` advances audio by trimming `|audioShiftMs|` from its start.
 */
export function computeAutoSyncPlan(
  soundDurationMs: number,
  pictureDurationMs: number,
  audioShiftMs: number,
): AutoSyncPlan {
  const safeSound = Math.max(500, Math.round(soundDurationMs));
  const safePicture = Math.max(500, Math.round(pictureDurationMs));
  const shift = Math.round(audioShiftMs);

  if (shift >= 0) {
    return {
      audioDelayMs: shift,
      audioTrimStartMs: 0,
      outputDurationMs: safePicture,
    };
  }

  const trimStart = Math.min(Math.max(0, safeSound - 500), Math.abs(shift));
  const remainingAudio = Math.max(500, safeSound - trimStart);
  const outputDurationMs = Math.max(500, Math.min(remainingAudio, safePicture));
  return {
    audioDelayMs: 0,
    audioTrimStartMs: trimStart,
    outputDurationMs,
  };
}

export function sortMarkers(markers: readonly AnswerMarker[]): AnswerMarker[] {
  return [...markers].sort((a, b) => a.timeMs - b.timeMs);
}

export function clampMarkerTime(timeMs: number, soundDurationMs: number): number {
  const maxTime = Math.max(0, Math.round(soundDurationMs));
  return Math.max(0, Math.min(maxTime, Math.round(timeMs)));
}

export function validateMarkers(
  markers: readonly AnswerMarker[],
  soundDurationMs: number,
): ValidationResult {
  const sorted = sortMarkers(markers);
  const issues: ValidationIssue[] = [];

  if (sorted.length < TIMING_CONSTANTS.MIN_MARKERS) {
    issues.push({
      code: 'count_low',
      markerIds: sorted.map((m) => m.id),
      message: `Mark at least ${TIMING_CONSTANTS.MIN_MARKERS} spoken guesses (currently ${sorted.length}).`,
    });
  }

  if (sorted.length > TIMING_CONSTANTS.MAX_MARKERS) {
    issues.push({
      code: 'count_high',
      markerIds: sorted.slice(TIMING_CONSTANTS.MAX_MARKERS).map((m) => m.id),
      message: `Keep at most ${TIMING_CONSTANTS.MAX_MARKERS} rounds per clip (currently ${sorted.length}).`,
    });
  }

  const missing = sorted.filter((m) => m.value === null);
  if (missing.length > 0) {
    issues.push({
      code: 'missing_value',
      markerIds: missing.map((m) => m.id),
      message: 'Assign a guessed finger count (1–5) to every round.',
    });
  }

  if (sorted.length > 0) {
    const first = sorted[0];
    if (first.timeMs < TIMING_CONSTANTS.FIRST_MARKER_MIN_MS) {
      issues.push({
        code: 'first_too_early',
        markerIds: [first.id],
        message: `Round 1 (${formatTimeDetailed(first.timeMs)}) must be at or after 00:01.50.`,
      });
    }

    const last = sorted[sorted.length - 1];
    const latestAllowed = soundDurationMs - TIMING_CONSTANTS.LAST_MARKER_TAIL_MARGIN_MS;
    if (soundDurationMs > 0 && last.timeMs > latestAllowed) {
      issues.push({
        code: 'last_too_late',
        markerIds: [last.id],
        message: `Last round (${formatTimeDetailed(last.timeMs)}) must end at least 1.00 s before audio ends.`,
      });
    }
  }

  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    const delta = curr.timeMs - prev.timeMs;
    if (delta < TIMING_CONSTANTS.MIN_MARKER_SPACING_MS) {
      issues.push({
        code: 'spacing_too_close',
        markerIds: [prev.id, curr.id],
        message: `Rounds ${i} and ${i + 1} are ${(delta / 1000).toFixed(2)} s apart (minimum 1.60 s).`,
      });
    }
  }

  return {
    valid: issues.length === 0,
    issues,
    sorted,
  };
}

export interface CueSchedule {
  events: CueEvent[];
  soundDurationMs: number;
  captureDeadlineMs: number;
}

export function buildCueSchedule(
  markers: readonly AnswerMarker[],
  soundDurationMs: number,
): CueSchedule {
  const sorted = sortMarkers(markers);
  const totalCueAdvance = TIMING_CONSTANTS.POSE_LEAD_MS + TIMING_CONSTANTS.CUE_ADVANCE_MS;

  const events: CueEvent[] = sorted.map((marker, index) => {
    const value: FingerValue = marker.value ?? 1;
    const answerMs = Math.round(marker.timeMs);
    const targetPoseMs = Math.max(0, answerMs - TIMING_CONSTANTS.POSE_LEAD_MS);
    const cueMs = Math.max(0, answerMs - totalCueAdvance);
    const holdUntilMs = Math.min(
      Math.round(soundDurationMs),
      answerMs + TIMING_CONSTANTS.POSE_HOLD_AFTER_MS,
    );

    return {
      markerId: marker.id,
      roundIndex: index + 1,
      value,
      cueMs,
      targetPoseMs,
      answerMs,
      holdUntilMs,
    };
  });

  return {
    events,
    soundDurationMs: Math.round(soundDurationMs),
    captureDeadlineMs: Math.round(soundDurationMs + TIMING_CONSTANTS.CAPTURE_TAIL_MS),
  };
}

export interface ActiveCueSnapshot {
  phase: 'rest' | 'move' | 'hold' | 'tail';
  currentEvent: CueEvent | null;
  nextEvent: CueEvent | null;
  progressToNext: number;
  msUntilNextCue: number;
  displayLabel: string;
  subLabel: string;
}

export function getActiveCueSnapshot(
  schedule: CueSchedule,
  elapsedMs: number,
): ActiveCueSnapshot {
  const events = schedule.events;
  if (elapsedMs >= schedule.soundDurationMs) {
    const last = events[events.length - 1] ?? null;
    return {
      phase: 'tail',
      currentEvent: last,
      nextEvent: null,
      progressToNext: 1,
      msUntilNextCue: 0,
      displayLabel: last ? `HOLD ${last.value}` : 'HOLD STEADY',
      subLabel: 'Keep hand still until auto-stop',
    };
  }

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (elapsedMs >= ev.cueMs && elapsedMs < ev.holdUntilMs) {
      const isHold = elapsedMs >= ev.targetPoseMs;
      const span = Math.max(1, ev.holdUntilMs - ev.cueMs);
      const progress = Math.min(1, Math.max(0, (elapsedMs - ev.cueMs) / span));
      return {
        phase: isHold ? 'hold' : 'move',
        currentEvent: ev,
        nextEvent: events[i + 1] ?? null,
        progressToNext: progress,
        msUntilNextCue: 0,
        displayLabel: `SHOW ${ev.value}`,
        subLabel: isHold
          ? `Round ${ev.roundIndex} · Hold through answer`
          : `Round ${ev.roundIndex} · Form ${ev.value} fingers now`,
      };
    }
  }

  const nextEvent = events.find((ev) => ev.cueMs > elapsedMs) ?? null;
  if (!nextEvent) {
    const last = events[events.length - 1] ?? null;
    return {
      phase: 'rest',
      currentEvent: last,
      nextEvent: null,
      progressToNext: 1,
      msUntilNextCue: 0,
      displayLabel: last ? `HOLD ${last.value}` : 'REST POSE',
      subLabel: 'Hold last pose cleanly',
    };
  }

  const prevHoldEnd =
    events
      .filter((ev) => ev.holdUntilMs <= elapsedMs)
      .at(-1)?.holdUntilMs ?? 0;
  const windowTotal = Math.max(1, nextEvent.cueMs - prevHoldEnd);
  const progress = Math.min(1, Math.max(0, (elapsedMs - prevHoldEnd) / windowTotal));

  return {
    phase: 'rest',
    currentEvent: null,
    nextEvent,
    progressToNext: progress,
    msUntilNextCue: Math.max(0, nextEvent.cueMs - elapsedMs),
    displayLabel: prevHoldEnd === 0 ? 'REST POSE' : 'RELAX / READY',
    subLabel: `Next: SHOW ${nextEvent.value} in ${((nextEvent.cueMs - elapsedMs) / 1000).toFixed(1)}s`,
  };
}

export function createRehearsalSchedule(): {
  durationMs: number;
  markers: AnswerMarker[];
  schedule: CueSchedule;
} {
  const durationMs = 12000;
  const markers: AnswerMarker[] = [
    { id: 'reh-1', timeMs: 3600, value: 3 },
    { id: 'reh-2', timeMs: 6800, value: 5 },
    { id: 'reh-3', timeMs: 10000, value: 2 },
  ];
  return {
    durationMs,
    markers,
    schedule: buildCueSchedule(markers, durationMs),
  };
}

export function formatTimeMMSS(ms: number): string {
  const safe = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatTimeDetailed(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const mins = Math.floor(clamped / 60000);
  const secs = Math.floor((clamped % 60000) / 1000);
  const centis = Math.floor((clamped % 1000) / 10);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(centis).padStart(2, '0')}`;
}

/** Positive settings play speech later; negative values advance it. */
export function computePicturePreservingPlan(pictureDurationMs: number, shiftMs: number): AutoSyncPlan {
  const delay = Number.isFinite(shiftMs) ? Math.round(shiftMs) : 0;
  return {
    audioDelayMs: Math.max(0, delay),
    audioTrimStartMs: Math.max(0, -delay),
    outputDurationMs: Math.max(500, Math.round(pictureDurationMs)),
  };
}
