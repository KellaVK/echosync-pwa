import { sortMarkers } from './timing';
import type {
  AnswerMarker,
  FingerValue,
  LensFactor,
  Orientation,
  SaveStatus,
  SessionManifest,
  SessionStage,
} from './types';

function createSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `echo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createEmptyManifest(
  orientation: Orientation = 'portrait',
  lens: LensFactor = '1x',
): SessionManifest {
  return {
    version: 1,
    sessionId: createSessionId(),
    stage: 'idle',
    attemptId: 1,
    orientation,
    lens,
    hasSoundTake: false,
    hasPictureTake: false,
    hasExport: false,
    soundDurationMs: 0,
    pictureDurationMs: 0,
    markers: [],
    exportMimeType: null,
    exportFileName: null,
    saveStatus: 'none',
    interruptionNote: null,
    updatedAt: Date.now(),
  };
}

export type StateListener = (manifest: SessionManifest) => void;

export class SessionCoordinator {
  private manifest: SessionManifest;
  private listeners = new Set<StateListener>();

  constructor(initial?: SessionManifest) {
    this.manifest = initial ? { ...initial, markers: [...initial.markers] } : createEmptyManifest();
  }

  get snapshot(): SessionManifest {
    return {
      ...this.manifest,
      markers: this.manifest.markers.map((m) => ({ ...m })),
    };
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => this.listeners.delete(listener);
  }

  private commit(patch: Partial<SessionManifest>): SessionManifest {
    this.manifest = {
      ...this.manifest,
      ...patch,
      updatedAt: Date.now(),
    };
    const snap = this.snapshot;
    for (const l of this.listeners) l(snap);
    return snap;
  }

  isCurrentAttempt(attemptId: number): boolean {
    return this.manifest.attemptId === attemptId;
  }

  resetSession(orientation: Orientation, lens: LensFactor): SessionManifest {
    this.manifest = createEmptyManifest(orientation, lens);
    const snap = this.snapshot;
    for (const l of this.listeners) l(snap);
    return snap;
  }

  restoreManifest(manifest: SessionManifest): SessionManifest {
    // Normalize any interrupted transient stage cleanly
    let stage: SessionStage = manifest.stage;
    let interruptionNote = manifest.interruptionNote;

    if (stage === 'recording_sound' || stage === 'finalizing_sound') {
      stage = 'idle';
      interruptionNote = 'Sound recording was interrupted before finalizing. Start a new sound take.';
    } else if (stage === 'countdown' || stage === 'recording_picture' || stage === 'finalizing_picture') {
      stage = manifest.hasSoundTake ? 'label_marks' : 'idle';
      interruptionNote = manifest.hasSoundTake
        ? 'Picture pass was interrupted. Your sound take and marks were preserved.'
        : null;
    } else if (stage === 'rendering') {
      stage = manifest.hasPictureTake ? 'label_marks' : 'idle';
      interruptionNote = 'Video composition was interrupted. Ready to render again.';
    } else if (stage === 'saving') {
      stage = 'review';
      return this.commit({
        stage,
        saveStatus: 'unknown',
        interruptionNote: 'Check Photos / Downloads before saving again.',
      });
    }

    this.manifest = {
      ...manifest,
      stage,
      interruptionNote,
      attemptId: manifest.attemptId + 1,
    };
    const snap = this.snapshot;
    for (const l of this.listeners) l(snap);
    return snap;
  }

  setPreCaptureConfig(orientation: Orientation, lens: LensFactor): void {
    if (this.manifest.stage !== 'idle') return;
    this.commit({ orientation, lens });
  }

  startRehearse(): SessionManifest {
    if (this.manifest.stage !== 'idle') return this.snapshot;
    return this.commit({
      stage: 'rehearse',
      attemptId: this.manifest.attemptId + 1,
      interruptionNote: null,
    });
  }

  exitRehearse(): SessionManifest {
    if (this.manifest.stage !== 'rehearse') return this.snapshot;
    return this.commit({
      stage: 'idle',
      attemptId: this.manifest.attemptId + 1,
    });
  }

  beginSoundPass(orientation: Orientation, lens: LensFactor): number {
    const nextAttempt = this.manifest.attemptId + 1;
    this.commit({
      stage: 'recording_sound',
      attemptId: nextAttempt,
      orientation,
      lens,
      hasSoundTake: false,
      hasPictureTake: false,
      hasExport: false,
      soundDurationMs: 0,
      pictureDurationMs: 0,
      markers: [],
      exportMimeType: null,
      exportFileName: null,
      saveStatus: 'none',
      interruptionNote: null,
    });
    return nextAttempt;
  }

  addSoundMark(attemptId: number, mediaTimeMs: number): AnswerMarker | null {
    if (!this.isCurrentAttempt(attemptId) || this.manifest.stage !== 'recording_sound') {
      return null;
    }
    const marker: AnswerMarker = {
      id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timeMs: Math.max(0, Math.round(mediaTimeMs)),
      value: null,
    };
    this.commit({
      markers: sortMarkers([...this.manifest.markers, marker]),
    });
    return marker;
  }

  beginFinalizingSound(attemptId: number): boolean {
    if (!this.isCurrentAttempt(attemptId) || this.manifest.stage !== 'recording_sound') {
      return false;
    }
    this.commit({ stage: 'finalizing_sound' });
    return true;
  }

  completeSoundPass(attemptId: number, soundDurationMs: number): boolean {
    if (!this.isCurrentAttempt(attemptId) || this.manifest.stage !== 'finalizing_sound') {
      return false;
    }
    this.commit({
      stage: 'label_marks',
      hasSoundTake: true,
      soundDurationMs: Math.round(soundDurationMs),
      interruptionNote: null,
    });
    return true;
  }

  failSoundPass(attemptId: number, reason: string): boolean {
    if (!this.isCurrentAttempt(attemptId)) return false;
    this.commit({
      stage: 'idle',
      hasSoundTake: false,
      markers: [],
      soundDurationMs: 0,
      interruptionNote: reason,
    });
    return true;
  }

  // Editing marks or values invalidates any prior picture take and export
  private invalidatePictureIfNeeded(): Partial<SessionManifest> {
    if (!this.manifest.hasPictureTake && !this.manifest.hasExport) {
      return {};
    }
    return {
      hasPictureTake: false,
      hasExport: false,
      pictureDurationMs: 0,
      exportMimeType: null,
      exportFileName: null,
      saveStatus: 'none',
    };
  }

  updateMarkerValue(markerId: string, value: FingerValue): void {
    const markers = this.manifest.markers.map((m) =>
      m.id === markerId ? { ...m, value } : m,
    );
    this.commit({
      markers,
      ...this.invalidatePictureIfNeeded(),
    });
  }

  updateMarkerTime(markerId: string, timeMs: number): void {
    const clamped = Math.max(0, Math.min(this.manifest.soundDurationMs, Math.round(timeMs)));
    const markers = sortMarkers(
      this.manifest.markers.map((m) => (m.id === markerId ? { ...m, timeMs: clamped } : m)),
    );
    this.commit({
      markers,
      ...this.invalidatePictureIfNeeded(),
    });
  }

  insertMarkerAt(timeMs: number): AnswerMarker | null {
    if (this.manifest.markers.length >= 5) return null;
    const clamped = Math.max(0, Math.min(this.manifest.soundDurationMs, Math.round(timeMs)));
    const marker: AnswerMarker = {
      id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timeMs: clamped,
      value: null,
    };
    this.commit({
      markers: sortMarkers([...this.manifest.markers, marker]),
      ...this.invalidatePictureIfNeeded(),
    });
    return marker;
  }

  deleteMarker(markerId: string): void {
    this.commit({
      markers: this.manifest.markers.filter((m) => m.id !== markerId),
      ...this.invalidatePictureIfNeeded(),
    });
  }

  enterPictureCountdown(): number {
    const nextAttempt = this.manifest.attemptId + 1;
    this.commit({
      stage: 'countdown',
      attemptId: nextAttempt,
      hasPictureTake: false,
      hasExport: false,
      pictureDurationMs: 0,
      exportMimeType: null,
      exportFileName: null,
      saveStatus: 'none',
      interruptionNote: null,
    });
    return nextAttempt;
  }

  beginPictureRecording(attemptId: number): boolean {
    if (!this.isCurrentAttempt(attemptId) || this.manifest.stage !== 'countdown') {
      return false;
    }
    this.commit({ stage: 'recording_picture' });
    return true;
  }

  beginFinalizingPicture(attemptId: number): boolean {
    if (
      !this.isCurrentAttempt(attemptId) ||
      (this.manifest.stage !== 'recording_picture' && this.manifest.stage !== 'countdown')
    ) {
      return false;
    }
    this.commit({ stage: 'finalizing_picture' });
    return true;
  }

  cancelPictureToMarks(attemptId: number, note?: string): boolean {
    if (!this.isCurrentAttempt(attemptId)) return false;
    this.commit({
      stage: 'label_marks',
      hasPictureTake: false,
      hasExport: false,
      interruptionNote: note ?? null,
    });
    return true;
  }

  completePicturePass(attemptId: number, pictureDurationMs: number): boolean {
    if (!this.isCurrentAttempt(attemptId) || this.manifest.stage !== 'finalizing_picture') {
      return false;
    }
    this.commit({
      stage: 'rendering',
      hasPictureTake: true,
      pictureDurationMs: Math.round(pictureDurationMs),
      interruptionNote: null,
    });
    return true;
  }

  completeRendering(
    attemptId: number,
    exportMimeType: string,
    exportFileName: string,
  ): boolean {
    if (!this.isCurrentAttempt(attemptId) || this.manifest.stage !== 'rendering') {
      return false;
    }
    this.commit({
      stage: 'review',
      hasExport: true,
      exportMimeType,
      exportFileName,
      saveStatus: 'none',
    });
    return true;
  }

  // Instant dual-track preview fallback if export runs on demand or fails
  enterReviewWithLiveComposite(attemptId: number, note?: string): boolean {
    if (!this.isCurrentAttempt(attemptId)) return false;
    this.commit({
      stage: 'review',
      hasExport: false,
      interruptionNote: note ?? null,
    });
    return true;
  }

  retakePicture(): number {
    return this.enterPictureCountdown();
  }

  returnToAdjustMarks(): SessionManifest {
    return this.commit({
      stage: 'label_marks',
      attemptId: this.manifest.attemptId + 1,
      interruptionNote: null,
    });
  }

  beginSaving(): boolean {
    if (this.manifest.stage !== 'review' && this.manifest.stage !== 'saved') {
      return false;
    }
    this.commit({
      stage: 'saving',
      saveStatus: 'pending',
    });
    return true;
  }

  finishSaving(status: Exclude<SaveStatus, 'none' | 'pending'>, note?: string): void {
    this.commit({
      stage: status === 'saved' ? 'saved' : 'review',
      saveStatus: status,
      interruptionNote: note ?? null,
    });
  }
}
