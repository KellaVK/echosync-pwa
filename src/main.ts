import { SessionCoordinator } from './core/stateMachine';
import {
  deleteDraftData,
  deleteLocalExportData,
  loadActiveManifest,
  loadLastClip,
  loadMediaData,
  loadSettings,
  persistActiveManifest,
  persistLastClip,
  persistMediaData,
  saveSettings,
  type LastClipRecord,
} from './core/storage';
import { computeAutoSyncPlan, formatTimeMMSS } from './core/timing';
import type {
  CameraUiMode,
  LensFactor,
  MediaStoreData,
  SessionSettings,
} from './core/types';
import { SoundPassRecorder } from './media/audioEngine';
import { CameraEngine, getLensZoomMultiplier } from './media/cameraEngine';
import { composeEchoSyncClip } from './media/compositor';
import { setupDialogPolyfills } from './ui/notifications';
import { ReviewView } from './ui/reviewView';

class EchoSyncCameraApp {
  private coordinator = new SessionCoordinator();
  private settings: SessionSettings = loadSettings();
  private mediaData: MediaStoreData | null = null;
  private lastClip: LastClipRecord | null = null;
  private lastPhotoDataUrl: string | null = null;

  private appEl = document.getElementById('app') as HTMLElement;
  private videoEl = document.getElementById('camera-video') as HTMLVideoElement;
  private simCanvas = document.getElementById('sim-canvas') as HTMLCanvasElement;
  private viewfinderEl = document.getElementById('viewfinder') as HTMLElement;
  private gridEl = document.getElementById('grid-overlay') as HTMLElement;
  private photoFlashVeil = document.getElementById('photo-flash-veil') as HTMLElement;

  private topbarIdleIcons = document.getElementById('topbar-idle-icons') as HTMLElement;
  private topbarLiveTimer = document.getElementById('topbar-live-timer') as HTMLElement;
  private timerReadout = document.getElementById('timer-readout') as HTMLElement;

  private flashBtn = document.getElementById('btn-flash') as HTMLButtonElement;
  private liveBadgeBtn = document.getElementById('btn-live-badge') as HTMLButtonElement;
  private macroBtn = document.getElementById('btn-macro') as HTMLButtonElement;
  private shutterBtn = document.getElementById('btn-shutter') as HTMLButtonElement;
  private flipBtn = document.getElementById('btn-flip') as HTMLButtonElement;
  private lastClipBtn = document.getElementById('btn-last-clip') as HTMLButtonElement;
  private thumbImg = document.getElementById('thumb-img') as HTMLImageElement;
  private thumbEmpty = document.getElementById('thumb-empty') as HTMLElement;

  private focusReticle = document.getElementById('focus-reticle') as HTMLElement;
  private exposureSun = document.getElementById('exposure-sun') as HTMLElement;
  private lensBar = document.getElementById('lens-bar') as HTMLElement;
  private modeCarousel = document.getElementById('mode-carousel') as HTMLElement;

  // Hidden performer settings dialog controls
  private audioShiftInput = document.getElementById('input-audio-shift') as HTMLInputElement;
  private audioShiftValue = document.getElementById('audio-shift-value') as HTMLElement;
  private togglePass2AudioBtn = document.getElementById('btn-toggle-pass2-audio') as HTMLButtonElement;
  private valPass2Audio = document.getElementById('val-pass2-audio') as HTMLElement;
  private toggleOrientationBtn = document.getElementById('btn-toggle-orientation') as HTMLButtonElement;
  private valOrientation = document.getElementById('val-orientation') as HTMLElement;
  private toggleGridBtn = document.getElementById('btn-toggle-grid') as HTMLButtonElement;
  private valGrid = document.getElementById('val-grid') as HTMLElement;
  private toggleDemoBtn = document.getElementById('btn-toggle-demo') as HTMLButtonElement;
  private valDemo = document.getElementById('val-demo') as HTMLElement;

  private camera: CameraEngine;
  private soundRecorder = new SoundPassRecorder();
  private reviewView: ReviewView;

  private uiMode: CameraUiMode = 'video';
  private isComposing = false;
  private composePromise: Promise<void> | null = null;
  private pass2AudioEl: HTMLAudioElement | null = null;
  private pass2AudioUrl: string | null = null;
  private timerRaf: number | null = null;
  private focusFadeTimer: number | null = null;

  constructor() {
    this.camera = new CameraEngine(this.videoEl);

    this.reviewView = new ReviewView({
      onBackToCamera: () => {
        // Keep camera clean and ready
      },
      onSaveClip: async () => {
        await this.handleSaveClip();
      },
      onShareClip: async () => {
        await this.handleShareClip();
      },
    });
  }

  async init(): Promise<void> {
    setupDialogPolyfills();
    this.bindUIEvents();
    this.applySettingsToUI();

    const [savedManifest, savedMedia, lastClip] = await Promise.all([
      loadActiveManifest(),
      loadMediaData(),
      loadLastClip(),
    ]);

    this.mediaData = savedMedia;
    this.lastClip = lastClip;
    this.updateLastClipThumbnail();

    if (savedManifest && savedManifest.hasSoundTake && !savedManifest.hasPictureTake) {
      // Pass 1 audio already captured; ready silently for Pass 2 video
      this.coordinator.restoreManifest(savedManifest);
    } else {
      this.coordinator.resetSession(this.settings.orientation, this.settings.lens);
    }

    await this.startCameraPreview();
    this.startSimulatedLoop();
    this.registerServiceWorker();
  }

  private bindUIEvents(): void {
    this.flashBtn.addEventListener('click', async () => {
      const active = await this.camera.toggleTorch();
      this.flashBtn.setAttribute('aria-pressed', String(active));
    });

    this.liveBadgeBtn.addEventListener('click', () => {
      const next = this.liveBadgeBtn.getAttribute('aria-pressed') !== 'true';
      this.liveBadgeBtn.setAttribute('aria-pressed', String(next));
    });

    this.macroBtn.addEventListener('click', () => {
      this.settings.showGrid = !this.settings.showGrid;
      saveSettings(this.settings);
      this.applySettingsToUI();
    });

    // Tap-to-focus yellow reticle + vertical exposure drag
    let focusDragStartY: number | null = null;
    this.viewfinderEl.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('button, .cam-lens-bar')) return;
      const rect = this.viewfinderEl.getBoundingClientRect();
      const x = Math.max(44, Math.min(rect.width - 44, e.clientX - rect.left));
      const y = Math.max(44, Math.min(rect.height - 44, e.clientY - rect.top));
      this.showFocusReticle(x, y);
      focusDragStartY = e.clientY;
    });

    this.viewfinderEl.addEventListener('pointermove', (e) => {
      if (focusDragStartY === null) return;
      const dy = focusDragStartY - e.clientY;
      if (Math.abs(dy) > 12) {
        const bias = Math.max(-1, Math.min(1, dy / 140));
        this.camera.setExposureBias(bias);
        const sunTop = Math.max(10, Math.min(90, 50 - bias * 40));
        this.exposureSun.style.top = `${sunTop}%`;
      }
    });

    window.addEventListener('pointerup', () => {
      focusDragStartY = null;
    });

    // Lens Switcher (.5 / 1x / 2)
    this.lensBar.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('.lens-btn');
      if (!btn) return;
      if (this.isCurrentlyRecording()) return;
      const lens = btn.dataset.lens as LensFactor;
      if (!lens) return;
      this.settings.lens = lens;
      saveSettings(this.settings);
      void this.camera.setLens(lens);
      this.applySettingsToUI();
    });

    // Mode Pill (VIDEO | PHOTO | PORTRAIT)
    this.modeCarousel.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('.mode-btn');
      if (!btn || this.isCurrentlyRecording()) return;
      const mode = btn.dataset.mode as CameraUiMode;
      if (!mode) return;
      this.setUiMode(mode);
    });

    // Shutter Button
    this.shutterBtn.addEventListener('click', () => {
      void this.handleShutterPress();
    });

    // Flip Camera
    this.flipBtn.addEventListener('click', async () => {
      if (this.isCurrentlyRecording()) return;
      await this.camera.flipCamera(this.settings.demoMode);
      this.applySettingsToUI();
    });

    // Bottom-left Circular Photos Thumbnail
    this.lastClipBtn.addEventListener('click', () => {
      void this.openViewer();
    });

    // Hidden Performer Settings inside 6-Dot Menu
    this.audioShiftInput.addEventListener('input', () => {
      this.settings.audioShiftMs = Number(this.audioShiftInput.value);
      saveSettings(this.settings);
      this.applySettingsToUI();
    });

    this.togglePass2AudioBtn.addEventListener('click', () => {
      this.settings.pass2AudioPlayback = !this.settings.pass2AudioPlayback;
      saveSettings(this.settings);
      this.applySettingsToUI();
    });

    this.toggleOrientationBtn.addEventListener('click', () => {
      if (this.isCurrentlyRecording()) return;
      this.settings.orientation =
        this.settings.orientation === 'portrait' ? 'landscape' : 'portrait';
      saveSettings(this.settings);
      this.camera.setOrientation(this.settings.orientation);
      this.applySettingsToUI();
    });

    this.toggleGridBtn.addEventListener('click', () => {
      this.settings.showGrid = !this.settings.showGrid;
      saveSettings(this.settings);
      this.applySettingsToUI();
    });

    this.toggleDemoBtn.addEventListener('click', async () => {
      this.settings.demoMode = !this.settings.demoMode;
      saveSettings(this.settings);
      await this.startCameraPreview();
    });

    document.getElementById('btn-reset-session')?.addEventListener('click', async () => {
      await deleteDraftData();
      this.mediaData = null;
      this.coordinator.resetSession(this.settings.orientation, this.settings.lens);
      this.setIdleChrome();
    });

    document.getElementById('btn-delete-export')?.addEventListener('click', async () => {
      await deleteLocalExportData();
      this.lastClip = null;
      this.lastPhotoDataUrl = null;
      this.updateLastClipThumbnail();
    });

    // Background interruption protection
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        const stage = this.coordinator.snapshot.stage;
        if (stage === 'recording_sound') {
          void this.stopPass1Audio();
        } else if (stage === 'recording_picture') {
          void this.stopPass2Video(this.coordinator.snapshot.attemptId);
        }
      }
    });
  }

  private isCurrentlyRecording(): boolean {
    const s = this.coordinator.snapshot.stage;
    return s === 'recording_sound' || s === 'recording_picture';
  }

  private async startCameraPreview(): Promise<void> {
    const res = await this.camera.startPreview({ demoMode: this.settings.demoMode });
    this.simCanvas.classList.toggle('is-hidden', !res.simulated);
    this.videoEl.classList.toggle('is-hidden', res.simulated);
    this.applySettingsToUI();
  }

  private startSimulatedLoop(): void {
    const draw = () => {
      if (this.camera.usingSimulatedFeed) {
        const rect = this.viewfinderEl.getBoundingClientRect();
        const w = Math.max(320, Math.round(rect.width || 390));
        const h = Math.max(320, Math.round(rect.height || 640));
        if (this.simCanvas.width !== w || this.simCanvas.height !== h) {
          this.simCanvas.width = w;
          this.simCanvas.height = h;
        }
        const ctx = this.simCanvas.getContext('2d');
        if (ctx) {
          const isPic = this.coordinator.snapshot.stage === 'recording_picture';
          this.camera.renderSimulatedFrame(ctx, w, h, isPic);
        }
      }
      requestAnimationFrame(draw);
    };
    requestAnimationFrame(draw);
  }

  private showFocusReticle(x: number, y: number): void {
    this.focusReticle.style.left = `${x}px`;
    this.focusReticle.style.top = `${y}px`;
    this.focusReticle.classList.remove('is-hidden');
    if (this.focusFadeTimer !== null) clearTimeout(this.focusFadeTimer);
    this.focusFadeTimer = window.setTimeout(() => {
      this.focusReticle.classList.add('is-hidden');
    }, 2000);
  }

  private applySettingsToUI(): void {
    this.appEl.dataset.orientation = this.settings.orientation;
    this.appEl.dataset.mode = this.uiMode;
    this.gridEl.classList.toggle('is-hidden', !this.settings.showGrid);
    this.macroBtn.setAttribute('aria-pressed', String(this.settings.showGrid));

    // Sync hidden settings dialog UI
    const shiftSec = (this.settings.audioShiftMs / 1000).toFixed(2);
    this.audioShiftInput.value = String(this.settings.audioShiftMs);
    this.audioShiftValue.textContent = `${this.settings.audioShiftMs >= 0 ? '+' : ''}${shiftSec} s`;

    this.togglePass2AudioBtn.setAttribute('aria-pressed', String(this.settings.pass2AudioPlayback));
    this.valPass2Audio.textContent = this.settings.pass2AudioPlayback ? 'On' : 'Off';
    this.valOrientation.textContent = this.settings.orientation === 'portrait' ? '9:16' : '16:9';

    this.toggleGridBtn.setAttribute('aria-pressed', String(this.settings.showGrid));
    this.valGrid.textContent = this.settings.showGrid ? 'On' : 'Off';

    this.toggleDemoBtn.setAttribute('aria-pressed', String(this.settings.demoMode));
    this.valDemo.textContent = this.settings.demoMode ? 'On' : 'Off';

    // Lens preview transform
    const zoom = getLensZoomMultiplier(this.settings.lens);
    const mirror = this.camera.currentFacingMode === 'user' ? -1 : 1;
    this.videoEl.style.transform = `scale(${mirror * zoom}, ${zoom})`;

    for (const btn of this.lensBar.querySelectorAll<HTMLButtonElement>('.lens-btn')) {
      const active = btn.dataset.lens === this.settings.lens;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
  }

  private setUiMode(mode: CameraUiMode): void {
    this.uiMode = mode;
    this.appEl.dataset.mode = mode;
    for (const btn of this.modeCarousel.querySelectorAll<HTMLButtonElement>('.mode-btn')) {
      btn.classList.toggle('is-active', btn.dataset.mode === mode);
    }
  }

  private setRecordingChrome(recording: boolean): void {
    this.shutterBtn.dataset.state = recording ? 'recording' : 'ready';
    this.topbarIdleIcons.classList.toggle('is-hidden', recording);
    this.topbarLiveTimer.classList.toggle('is-hidden', !recording);
    this.modeCarousel.classList.toggle('is-locked', recording);
    this.lensBar.classList.toggle('is-hidden', recording);
  }

  private setIdleChrome(): void {
    if (this.timerRaf !== null) {
      cancelAnimationFrame(this.timerRaf);
      this.timerRaf = null;
    }
    this.timerReadout.textContent = '00:00';
    this.setRecordingChrome(false);
  }

  private async handleShutterPress(): Promise<void> {
    if (this.uiMode === 'photo' || this.uiMode === 'portrait') {
      this.captureStillPhoto();
      return;
    }

    const snap = this.coordinator.snapshot;

    if (snap.stage === 'recording_sound') {
      await this.stopPass1Audio();
      return;
    }

    if (snap.stage === 'recording_picture') {
      await this.stopPass2Video(snap.attemptId);
      return;
    }

    // Zero-input seamless two-pass routing:
    // If Pass 1 sound is already recorded, next shutter press immediately starts Pass 2 video!
    if (snap.hasSoundTake && !snap.hasPictureTake && this.mediaData?.soundBlob) {
      await this.startPass2Video();
      return;
    }

    // Otherwise start a fresh Pass 1 audio recording
    await this.startPass1Audio();
  }

  private captureStillPhoto(): void {
    this.photoFlashVeil.classList.add('is-flashing');
    setTimeout(() => this.photoFlashVeil.classList.remove('is-flashing'), 140);

    try {
      const canvas = document.createElement('canvas');
      canvas.width = 720;
      canvas.height = 960;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      if (this.camera.usingSimulatedFeed || this.videoEl.readyState < 2) {
        this.camera.renderSimulatedFrame(ctx, canvas.width, canvas.height, false);
      } else {
        ctx.drawImage(this.videoEl, 0, 0, canvas.width, canvas.height);
      }
      this.lastPhotoDataUrl = canvas.toDataURL('image/jpeg', 0.9);
      this.thumbImg.src = this.lastPhotoDataUrl;
      this.thumbImg.classList.remove('is-hidden');
      this.thumbEmpty.classList.add('is-hidden');
    } catch {
      // Ignore snapshot error
    }
  }

  // --- PASS 1: AUDIO (visually indistinguishable from normal Video recording) ---
  private async startPass1Audio(): Promise<void> {
    const attemptId = this.coordinator.beginSoundPass(
      this.settings.orientation,
      this.settings.lens,
    );
    this.timerReadout.textContent = '00:00';
    this.setRecordingChrome(true);

    await this.soundRecorder.start({
      demoMode: this.settings.demoMode,
      onConfirmedStart: () => {
        if (!this.coordinator.isCurrentAttempt(attemptId)) return;
        const tick = () => {
          if (!this.coordinator.isCurrentAttempt(attemptId)) return;
          if (this.coordinator.snapshot.stage !== 'recording_sound') return;
          this.timerReadout.textContent = formatTimeMMSS(
            this.soundRecorder.getMediaElapsedMs(),
          );
          this.timerRaf = requestAnimationFrame(tick);
        };
        this.timerRaf = requestAnimationFrame(tick);
      },
      onError: () => {
        if (!this.coordinator.isCurrentAttempt(attemptId)) return;
        this.setIdleChrome();
        this.coordinator.resetSession(this.settings.orientation, this.settings.lens);
      },
    });
  }

  private async stopPass1Audio(): Promise<void> {
    const snap = this.coordinator.snapshot;
    const attemptId = snap.attemptId;
    if (!this.coordinator.beginFinalizingSound(attemptId)) return;

    this.setIdleChrome();

    try {
      const result = await this.soundRecorder.stop();
      if (!this.coordinator.isCurrentAttempt(attemptId)) return;

      this.mediaData = {
        sessionId: snap.sessionId,
        soundBlob: result.blob,
        soundWaveform: result.waveform,
      };
      await persistMediaData(this.mediaData);
      this.coordinator.completeSoundPass(attemptId, result.durationMs);
      await persistActiveManifest(this.coordinator.snapshot);
    } catch {
      this.coordinator.resetSession(this.settings.orientation, this.settings.lens);
    }
  }

  // --- PASS 2: PICTURE (zero inputs, auto-shifts audio on compose) ---
  private async startPass2Video(): Promise<void> {
    const snap = this.coordinator.snapshot;
    const attemptId = this.coordinator.enterPictureCountdown();
    this.coordinator.beginPictureRecording(attemptId);

    const plan = computeAutoSyncPlan(
      snap.soundDurationMs,
      snap.soundDurationMs + Math.max(0, this.settings.audioShiftMs),
      this.settings.audioShiftMs,
    );
    const autoStopMs = Math.max(
      snap.soundDurationMs + Math.max(0, this.settings.audioShiftMs),
      plan.outputDurationMs,
    );

    this.timerReadout.textContent = '00:00';
    this.setRecordingChrome(true);

    // Optional silent/earpiece playback of Pass 1 audio during Pass 2 if enabled in 6-dot menu
    if (this.settings.pass2AudioPlayback && this.mediaData?.soundBlob) {
      this.pass2AudioUrl = URL.createObjectURL(this.mediaData.soundBlob);
      this.pass2AudioEl = new Audio(this.pass2AudioUrl);
      this.pass2AudioEl.volume = 0.85;
    }

    await this.camera.startPictureRecording({
      orientation: this.settings.orientation,
      lens: this.settings.lens,
      onConfirmedStart: () => {
        if (!this.coordinator.isCurrentAttempt(attemptId)) return;
        void this.pass2AudioEl?.play().catch(() => {});

        const tick = () => {
          if (!this.coordinator.isCurrentAttempt(attemptId)) return;
          if (this.coordinator.snapshot.stage !== 'recording_picture') return;
          const elapsed = this.camera.getRecordingElapsedMs();
          this.timerReadout.textContent = formatTimeMMSS(elapsed);

          if (elapsed >= autoStopMs) {
            void this.stopPass2Video(attemptId);
            return;
          }
          this.timerRaf = requestAnimationFrame(tick);
        };
        this.timerRaf = requestAnimationFrame(tick);
      },
      onError: () => {
        this.stopPass2AudioPlayback();
        this.setIdleChrome();
        this.coordinator.cancelPictureToMarks(attemptId);
      },
    });
  }

  private stopPass2AudioPlayback(): void {
    if (this.pass2AudioEl) {
      this.pass2AudioEl.pause();
      this.pass2AudioEl = null;
    }
    if (this.pass2AudioUrl) {
      URL.revokeObjectURL(this.pass2AudioUrl);
      this.pass2AudioUrl = null;
    }
  }

  private async stopPass2Video(attemptId: number): Promise<void> {
    if (!this.coordinator.beginFinalizingPicture(attemptId)) return;

    this.stopPass2AudioPlayback();
    this.setIdleChrome();

    try {
      const picResult = await this.camera.stopPictureRecording();
      if (!this.coordinator.isCurrentAttempt(attemptId)) return;

      const snap = this.coordinator.snapshot;
      this.mediaData = {
        ...(this.mediaData ?? { sessionId: snap.sessionId }),
        pictureBlob: picResult.blob,
        thumbnailDataUrl: picResult.thumbnailDataUrl,
      };
      this.lastPhotoDataUrl = null;
      this.updateLastClipThumbnail();
      await persistMediaData(this.mediaData);

      this.coordinator.completePicturePass(attemptId, picResult.durationMs);

      // Silently compose in background so the camera never reveals processing chrome
      this.isComposing = true;
      this.composePromise = this.composeSilently(attemptId);
    } catch {
      this.coordinator.resetSession(this.settings.orientation, this.settings.lens);
    }
  }

  private async composeSilently(attemptId: number): Promise<void> {
    try {
      const snap = this.coordinator.snapshot;
      const soundBlob = this.mediaData?.soundBlob;
      const pictureBlob = this.mediaData?.pictureBlob;
      if (!soundBlob || !pictureBlob) return;

      const composed = await composeEchoSyncClip({
        soundBlob,
        pictureBlob,
        soundDurationMs: snap.soundDurationMs,
        pictureDurationMs: snap.pictureDurationMs,
        audioShiftMs: this.settings.audioShiftMs,
        orientation: snap.orientation,
      });

      if (!this.coordinator.isCurrentAttempt(attemptId)) return;

      this.mediaData = {
        ...(this.mediaData ?? { sessionId: snap.sessionId }),
        exportBlob: composed.blob,
      };
      await persistMediaData(this.mediaData);

      this.lastClip = {
        sessionId: snap.sessionId,
        fileName: composed.fileName,
        mimeType: composed.mimeType,
        durationMs: composed.durationMs,
        orientation: snap.orientation,
        blob: composed.blob,
        thumbnailDataUrl: this.mediaData.thumbnailDataUrl ?? null,
        savedToDevice: false,
        createdAt: Date.now(),
      };
      await persistLastClip(this.lastClip);
      this.updateLastClipThumbnail();

      this.coordinator.completeRendering(attemptId, composed.mimeType, composed.fileName);
      // Reset coordinator silently to idle so camera stays ready for any next trick,
      // while lastClip stays ready in the circular Photos thumbnail!
      this.coordinator.resetSession(this.settings.orientation, this.settings.lens);
      await persistActiveManifest(this.coordinator.snapshot);
    } catch {
      // Keep dual-track fallback accessible via lastClip/mediaData
    } finally {
      this.isComposing = false;
    }
  }

  private async openViewer(): Promise<void> {
    if (this.isComposing && this.composePromise) {
      await this.composePromise;
    }

    if (this.lastPhotoDataUrl) {
      this.reviewView.loadPhoto(this.lastPhotoDataUrl);
      this.reviewView.show();
      return;
    }

    const clip = this.lastClip ?? (await loadLastClip());
    if (clip) {
      this.lastClip = clip;
      this.reviewView.loadSources({
        manifest: {
          ...this.coordinator.snapshot,
          soundDurationMs: clip.durationMs,
          exportFileName: clip.fileName,
          exportMimeType: clip.mimeType,
          saveStatus: clip.savedToDevice ? 'saved' : 'none',
        },
        exportBlob: clip.blob,
      });
      this.reviewView.show();
      return;
    }

    if (this.mediaData?.pictureBlob && this.mediaData?.soundBlob) {
      const snap = this.coordinator.snapshot;
      const plan = computeAutoSyncPlan(
        snap.soundDurationMs,
        snap.pictureDurationMs,
        this.settings.audioShiftMs,
      );
      this.reviewView.loadSources({
        manifest: {
          ...snap,
          soundDurationMs: plan.outputDurationMs,
        },
        pictureBlob: this.mediaData.pictureBlob,
        soundBlob: this.mediaData.soundBlob,
        audioShiftMs: plan.audioDelayMs,
      });
      this.reviewView.show();
    }
  }

  private async handleSaveClip(): Promise<void> {
    if (this.lastPhotoDataUrl) {
      const a = document.createElement('a');
      a.href = this.lastPhotoDataUrl;
      a.download = `IMG_${Math.floor(1000 + Math.random() * 9000)}.jpg`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }

    const blob = this.lastClip?.blob ?? this.mediaData?.exportBlob;
    if (!blob) return;

    const fileName = this.lastClip?.fileName ?? `IMG_${Math.floor(1000 + Math.random() * 9000)}.mp4`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);

    if (this.lastClip) {
      this.lastClip.savedToDevice = true;
      await persistLastClip(this.lastClip);
    }
    this.reviewView.updateReceipt({
      ...this.coordinator.snapshot,
      saveStatus: 'saved',
    });
  }

  private async handleShareClip(): Promise<void> {
    const blob = this.lastClip?.blob ?? this.mediaData?.exportBlob;
    if (!blob) return;

    const fileName = this.lastClip?.fileName ?? `IMG_${Math.floor(1000 + Math.random() * 9000)}.mp4`;
    const file = new File([blob], fileName, { type: blob.type || 'video/mp4' });

    if (
      typeof navigator.share === 'function' &&
      (!navigator.canShare || navigator.canShare({ files: [file] }))
    ) {
      try {
        await navigator.share({ files: [file], title: fileName });
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
      }
    }

    await this.handleSaveClip();
  }

  private updateLastClipThumbnail(): void {
    const src =
      this.lastPhotoDataUrl ||
      this.mediaData?.thumbnailDataUrl ||
      this.lastClip?.thumbnailDataUrl;
    if (src) {
      this.thumbImg.src = src;
      this.thumbImg.classList.remove('is-hidden');
      this.thumbEmpty.classList.add('is-hidden');
    } else {
      this.thumbImg.classList.add('is-hidden');
      this.thumbEmpty.classList.remove('is-hidden');
    }
  }

  private registerServiceWorker(): void {
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
      });
    }
  }
}

const app = new EchoSyncCameraApp();
void app.init();
