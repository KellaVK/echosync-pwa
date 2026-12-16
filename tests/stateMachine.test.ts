import { describe, expect, it } from 'vitest';
import { SessionCoordinator } from '../src/core/stateMachine';

describe('SessionCoordinator State Machine', () => {
  it('progresses through the full two-pass lifecycle and ignores stale attempt callbacks', () => {
    const coord = new SessionCoordinator();
    const attempt1 = coord.beginSoundPass('portrait', '1x');
    expect(coord.snapshot.stage).toBe('recording_sound');

    coord.addSoundMark(attempt1, 3200);
    coord.addSoundMark(attempt1, 6400);
    // Stale attempt should be ignored
    expect(coord.addSoundMark(attempt1 - 1, 8000)).toBeNull();
    expect(coord.snapshot.markers).toHaveLength(2);

    expect(coord.beginFinalizingSound(attempt1)).toBe(true);
    expect(coord.completeSoundPass(attempt1, 9000)).toBe(true);
    expect(coord.snapshot.stage).toBe('label_marks');

    const m1 = coord.snapshot.markers[0].id;
    const m2 = coord.snapshot.markers[1].id;
    coord.updateMarkerValue(m1, 2);
    coord.updateMarkerValue(m2, 4);

    const attempt2 = coord.enterPictureCountdown();
    expect(coord.snapshot.stage).toBe('countdown');
    expect(coord.beginPictureRecording(attempt2)).toBe(true);
    expect(coord.beginFinalizingPicture(attempt2)).toBe(true);
    expect(coord.completePicturePass(attempt2, 9500)).toBe(true);
    expect(coord.snapshot.stage).toBe('rendering');
    expect(coord.completeRendering(attempt2, 'video/mp4', 'EchoSync.mp4')).toBe(true);
    expect(coord.snapshot.stage).toBe('review');

    expect(coord.beginSaving()).toBe(true);
    coord.finishSaving('saved');
    expect(coord.snapshot.stage).toBe('saved');
  });

  it('invalidates picture take and export when marks or values are adjusted', () => {
    const coord = new SessionCoordinator();
    const a1 = coord.beginSoundPass('portrait', '1x');
    coord.addSoundMark(a1, 3000);
    coord.addSoundMark(a1, 6000);
    coord.beginFinalizingSound(a1);
    coord.completeSoundPass(a1, 9000);

    const a2 = coord.enterPictureCountdown();
    coord.beginPictureRecording(a2);
    coord.beginFinalizingPicture(a2);
    coord.completePicturePass(a2, 9500);
    coord.completeRendering(a2, 'video/mp4', 'EchoSync.mp4');
    expect(coord.snapshot.hasPictureTake).toBe(true);
    expect(coord.snapshot.hasExport).toBe(true);

    coord.returnToAdjustMarks();
    const firstId = coord.snapshot.markers[0].id;
    coord.updateMarkerValue(firstId, 5);
    expect(coord.snapshot.hasPictureTake).toBe(false);
    expect(coord.snapshot.hasExport).toBe(false);
  });

  it('handles interrupted saving state on restore by flagging unknown save status', () => {
    const coord = new SessionCoordinator();
    const a1 = coord.beginSoundPass('portrait', '1x');
    coord.addSoundMark(a1, 3000);
    coord.addSoundMark(a1, 6000);
    coord.beginFinalizingSound(a1);
    coord.completeSoundPass(a1, 9000);
    const a2 = coord.enterPictureCountdown();
    coord.beginPictureRecording(a2);
    coord.beginFinalizingPicture(a2);
    coord.completePicturePass(a2, 9500);
    coord.completeRendering(a2, 'video/mp4', 'EchoSync.mp4');
    coord.beginSaving();

    const restored = coord.restoreManifest(coord.snapshot);
    expect(restored.stage).toBe('review');
    expect(restored.saveStatus).toBe('unknown');
    expect(restored.interruptionNote).toContain('Check Photos');
  });
});
