export type Orientation = 'portrait' | 'landscape';
export type CueModality = 'visual' | 'visual_haptic';
export type LensFactor = '0.5' | '1x' | '2';
export type FingerValue = 1 | 2 | 3 | 4 | 5;
export type CameraUiMode = 'video' | 'photo' | 'portrait';

export type SessionStage =
  | 'idle'
  | 'recording_sound'
  | 'finalizing_sound'
  | 'label_marks'
  | 'countdown'
  | 'recording_picture'
  | 'finalizing_picture'
  | 'rendering'
  | 'review'
  | 'saving'
  | 'saved'
  | 'rehearse';

export type SaveStatus = 'none' | 'pending' | 'saved' | 'failed' | 'unknown';

export interface AnswerMarker {
  id: string;
  timeMs: number;
  value: FingerValue | null;
}

export interface CueEvent {
  markerId: string;
  roundIndex: number;
  value: FingerValue;
  cueMs: number;
  targetPoseMs: number;
  answerMs: number;
  holdUntilMs: number;
}

export type ValidationIssueCode =
  | 'count_low'
  | 'count_high'
  | 'missing_value'
  | 'first_too_early'
  | 'last_too_late'
  | 'spacing_too_close';

export interface ValidationIssue {
  code: ValidationIssueCode;
  markerIds: string[];
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
  sorted: AnswerMarker[];
}

export interface SessionSettings {
  orientation: Orientation;
  showGrid: boolean;
  cueModality: CueModality;
  lens: LensFactor;
  framingNoteDismissed: boolean;
  demoMode: boolean;
  audioShiftMs: number;
  pass2AudioPlayback: boolean;
  autoSaveClip: boolean;
}

export interface SessionManifest {
  version: 1;
  sessionId: string;
  stage: SessionStage;
  attemptId: number;
  orientation: Orientation;
  lens: LensFactor;
  hasSoundTake: boolean;
  hasPictureTake: boolean;
  hasExport: boolean;
  soundDurationMs: number;
  pictureDurationMs: number;
  markers: AnswerMarker[];
  exportMimeType: string | null;
  exportFileName: string | null;
  saveStatus: SaveStatus;
  interruptionNote: string | null;
  updatedAt: number;
}

export interface MediaStoreData {
  sessionId: string;
  soundBlob?: Blob;
  soundWaveform?: number[];
  pictureBlob?: Blob;
  exportBlob?: Blob;
  thumbnailDataUrl?: string;
}
