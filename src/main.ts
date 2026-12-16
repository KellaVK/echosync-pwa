import { SessionCoordinator } from './core/stateMachine';
import {
  deleteDraftData,
  deleteGalleryItem,
  deleteLocalExportData,
  loadGalleryItems,
  loadMediaData,
  loadSettings,
  persistActiveManifest,
  persistMediaData,
  saveGalleryItem,
  saveSettings,
  type GalleryItem,
} from './core/storage';
import { formatTimeMMSS } from './core/timing';
import type {
  CameraUiMode,
  LensFactor,
  MediaStoreData,
  SessionSettings,
} from './core/types';
import { getUnlockedAudioContext } from './media/audioContext';
import { CameraEngine, isIOSCameraBrowser, getLensZoomMultiplier } from './media/cameraEngine';
import { composeEchoSyncClip } from './media/compositor';
import { setupDialogPolyfills } from './ui/notifications';
import { ReviewView } from './ui/reviewView';

class EchoSyncCameraApp {
  private coordinator = new SessionCoordinator();
  private settings: SessionSettings = loadSettings();
  private mediaData: MediaStoreData | null = null;
  private gallery: GalleryItem[] = [];
  private selectedItem: GalleryItem | null = null;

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
  private stylesGridBtn = document.getElementById('btn-styles-grid') as HTMLButtonElement;
  private shutterBtn = document.getElementById('btn-shutter') as HTMLButtonElement;
  private flipBtn = document.getElementById('btn-flip') as HTMLButtonElement;
  private lastClipBtn = document.getElementById('btn-last-clip') as HTMLButtonElement;
  private thumbImg = document.getElementById('thumb-img') as HTMLImageElement;
  private thumbEmpty = document.getElementById('thumb-empty') as HTMLElement;

  private focusReticle = document.getElementById('focus-reticle') as HTMLElement;
  private exposureSun = document.getElementById('exposure-sun') as HTMLElement;
  private errorPill = document.getElementById('cam-error-pill') as HTMLButtonElement;
  private lensBar = document.getElementById('lens-bar') as HTMLElement;
  private modeCarousel = document.getElementById('mode-carousel') as HTMLElement;

  // Secret settings dialog (only accessible via triple-tap on Live Photo icon)
  private settingsDialog = document.getElementById('dialog-settings') as HTMLDialogElement;
  private audioShiftInput = document.getElementById('input-audio-shift') as HTMLInputElement;
  private audioShiftValue = document.getElementById('audio-shift-value') as HTMLElement;
  private toggleAutoSaveBtn = document.getElementById('btn-toggle-autosave') as HTMLButtonElement;
  private valAutoSave = document.getElementById('val-autosave') as HTMLElement;
  private toggleOrientationBtn = document.getElementById('btn-toggle-orientation') as HTMLButtonElement;
  private valOrientation = document.getElementById('val-orientation') as HTMLElement;
  private toggleGridBtn = document.getElementById('btn-toggle-grid') as HTMLButtonElement;
  private valGrid = document.getElementById('val-grid') as HTMLElement;
  private toggleDemoBtn = document.getElementById('btn-toggle-demo') as HTMLButtonElement;
  private valDemo = document.getElementById('val-demo') as HTMLElement;
  private reapplyOffsetBtn = document.getElementById('btn-reapply-offset') as HTMLButtonElement;

  private camera: CameraEngine;
  private reviewView: ReviewView;

  private uiMode: CameraUiMode = 'video';
  private isRecordingSinglePass = false;
  private isComposing = false;
  private composePromise: Promise<void> | null = null;
  private timerRaf: number | null = null;
  private focusFadeTimer: number | null = null;
  private livePhotoTapTimes: number[] = [];

  constructor() {
    this.camera = new CameraEngine(this.videoEl);

    this.reviewView = new ReviewView({
      onBackToCamera: () => {
        this.updateLastClipThumbnail();
      },
      onSaveClip: async () => {
        await this.handleSaveOrShareActive();
      },
      onDownloadClip: async () => {
        await this.handleDirectDownloadActive();
      },
      onSelectGalleryItem: (item) => {
        this.selectedItem = item;
        this.reviewView.renderFilmstrip(this.gallery, item.id);
        this.reviewView.loadGalleryItem(item);
      },
      onToggleFavorite: async (item) => {
        const updated: GalleryItem = { ...item, favorite: !item.favorite };
        await saveGalleryItem(updated);
        this.gallery = await loadGalleryItems();
        this.selectedItem = updated;
        this.reviewView.renderFilmstrip(this.gallery, updated.id);
        this.reviewView.loadGalleryItem(updated);
      },
      onDeleteItem: async (item) => {
        await deleteGalleryItem(item.id);
        this.gallery = await loadGalleryItems();
        if (this.gallery.length === 0) {
          this.mediaData = null;
          await deleteDraftData();
        }
        this.updateLastClipThumbnail();
        this.applySettingsToUI();
        const next = this.gallery.at(-1) ?? null;
        this.selectedItem = next;
        if (!next) {
          this.reviewView.hide();
          return;
        }
        this.reviewView.renderFilmstrip(this.gallery, next.id);
        this.reviewView.loadGalleryItem(next);
      },
      onDeleteAllItems: async () => {
        await deleteDraftData();
        await deleteLocalExportData();
        this.mediaData = null;
        this.gallery = [];
        this.selectedItem = null;
        this.updateLastClipThumbnail();
        this.applySettingsToUI();
        this.reviewView.hide();
      },
    });
  }

  async init(): Promise<void> {
    setupDialogPolyfills();
    this.bindUIEvents();
    this.applySettingsToUI();

    const [savedMedia, items] = await Promise.all([
      loadMediaData(),
      loadGalleryItems(),
    ]);

    this.mediaData = savedMedia;
    this.gallery = items;
    this.selectedItem = items.at(-1) ?? null;
    this.updateLastClipThumbnail();
    this.coordinator.resetSession(this.settings.orientation, this.settings.lens);

    await this.startCameraPreview();
    this.startSimulatedLoop();
    this.registerServiceWorker();
  }

  private bindUIEvents(): void {
    this.flashBtn.addEventListener('click', async () => {
      const active = await this.camera.toggleTorch();
      this.flashBtn.setAttribute('aria-pressed', String(active));
    });

    // Live Photo icon: single/double tap toggles Live Photo state;
    // ONLY triple-tap within 750ms opens the secret Camera Options dialog
    this.liveBadgeBtn.addEventListener('click', () => {
      const now = performance.now();
      this.livePhotoTapTimes = this.livePhotoTapTimes.filter((t) => now - t <= 750);
      this.livePhotoTapTimes.push(now);

      if (this.livePhotoTapTimes.length >= 3) {
        this.livePhotoTapTimes = [];
        if (!this.settingsDialog.open) {
          this.applySettingsToUI();
          this.settingsDialog.showModal();
        }
        return;
      }

      const next = this.liveBadgeBtn.getAttribute('aria-pressed') !== 'true';
      this.liveBadgeBtn.setAttribute('aria-pressed', String(next));
    });

    this.macroBtn.addEventListener('click', () => {
      const next = this.macroBtn.getAttribute('aria-pressed') !== 'true';
      this.macroBtn.setAttribute('aria-pressed', String(next));
    });

    this.stylesGridBtn.addEventListener('click', () => {
      const next = this.stylesGridBtn.getAttribute('aria-pressed') !== 'true';
      this.stylesGridBtn.setAttribute('aria-pressed', String(next));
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
      if (!btn || this.isRecordingSinglePass) return;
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
      if (!btn || this.isRecordingSinglePass) return;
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
      if (this.isRecordingSinglePass) return;
      await this.camera.flipCamera(this.settings.demoMode);
      this.applySettingsToUI();
    });

    // Bottom-left Circular Photos Thumbnail
    this.lastClipBtn.addEventListener('click', () => {
      void this.openViewer();
    });

    this.errorPill.addEventListener('click', () => {
      this.errorPill.classList.add('is-hidden');
    });

    // Secret Settings Controls
    this.audioShiftInput.addEventListener('input', () => {
      this.settings.audioShiftMs = Number(this.audioShiftInput.value);
      saveSettings(this.settings);
      this.applySettingsToUI();
    });

    this.toggleAutoSaveBtn.addEventListener('click', () => {
      this.settings.autoSaveClip = !this.settings.autoSaveClip;
      saveSettings(this.settings);
      this.applySettingsToUI();
    });

    this.toggleOrientationBtn.addEventListener('click', () => {
      if (this.isRecordingSinglePass) return;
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

    this.reapplyOffsetBtn.addEventListener('click', async () => {
      const videoBlob = this.mediaData?.pictureBlob;
      if (!videoBlob) return;
      const snap = this.coordinator.snapshot;
      const dur = snap.soundDurationMs || this.selectedItem?.durationMs || 4000;
      this.reapplyOffsetBtn.disabled = true;
      this.reapplyOffsetBtn.textContent = 'Applying…';
      try {
        await this.composeFromSinglePass(snap.attemptId, videoBlob, dur);
      } finally {
        this.reapplyOffsetBtn.disabled = false;
        this.reapplyOffsetBtn.textContent = 'Re-Apply Offset';
      }
    });

    document.getElementById('btn-delete-export')?.addEventListener('click', async () => {
      await deleteDraftData();
      await deleteLocalExportData();
      this.mediaData = null;
      this.gallery = [];
      this.selectedItem = null;
      this.updateLastClipThumbnail();
      this.applySettingsToUI();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && this.isRecordingSinglePass) {
        void this.stopSinglePass();
      }
    });
  }

  private async startCameraPreview(): Promise<void> {
    const res = await this.camera.startPreview({ demoMode: this.settings.demoMode });
    this.simCanvas.classList.toggle('is-hidden', !res.simulated);
    this.videoEl.classList.toggle('is-hidden', res.simulated);
    this.applySettingsToUI();
  }

  private startSimulatedLoop(): void {
    const ios = isIOSCameraBrowser();
    const draw = () => {
      const demo = this.camera.usingSimulatedFeed;
      const liveCanvas = ios && !demo && this.uiMode === 'video';
      if (demo || liveCanvas) {
        // Keep the last good frame during the iPhone's camera-to-A/V switch.
        const ready = demo || (this.videoEl.readyState >= 2 &&
          this.videoEl.videoWidth > 0 && this.videoEl.videoHeight > 0);
        if (ready) {
          const scale = Math.min(2, window.devicePixelRatio || 1);
          const w = Math.max(1, Math.round(this.viewfinderEl.clientWidth * scale));
          const h = Math.max(1, Math.round(this.viewfinderEl.clientHeight * scale));
          if (this.simCanvas.width !== w || this.simCanvas.height !== h) {
            this.simCanvas.width = w;
            this.simCanvas.height = h;
          }
          const ctx = this.simCanvas.getContext('2d');
          if (ctx) {
            if (demo) this.camera.renderSimulatedFrame(ctx, w, h, false);
            else this.camera.renderLivePreview(ctx, w, h);
            if (this.simCanvas.classList.contains('is-hidden')) {
              this.simCanvas.classList.remove('is-hidden');
            }
          }
        }
      } else if (!this.simCanvas.classList.contains('is-hidden')) {
        this.simCanvas.classList.add('is-hidden');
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

    const shiftSec = (Math.abs(this.settings.audioShiftMs) / 1000).toFixed(2);
    this.audioShiftInput.value = String(this.settings.audioShiftMs);
    this.audioShiftValue.textContent = this.settings.audioShiftMs === 0
      ? 'Off'
      : `${shiftSec} s ${this.settings.audioShiftMs > 0 ? 'later' : 'earlier'}`;
    this.toggleAutoSaveBtn.setAttribute('aria-pressed', String(this.settings.autoSaveClip));
    this.valAutoSave.textContent = this.settings.autoSaveClip ? 'On' : 'Off';
    this.valOrientation.textContent = this.settings.orientation === 'portrait' ? '9:16' : '16:9';

    this.toggleGridBtn.setAttribute('aria-pressed', String(this.settings.showGrid));
    this.valGrid.textContent = this.settings.showGrid ? 'On' : 'Off';

    this.toggleDemoBtn.setAttribute('aria-pressed', String(this.settings.demoMode));
    this.valDemo.textContent = this.settings.demoMode ? 'On' : 'Off';

    this.reapplyOffsetBtn.disabled = !this.mediaData?.pictureBlob;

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
      await this.captureStillPhoto();
      return;
    }

    // Unlock AudioContext synchronously inside user click before any async calls
    getUnlockedAudioContext();

    if (this.isRecordingSinglePass) {
      await this.stopSinglePass();
    } else {
      await this.startSinglePass();
    }
  }

  private async captureStillPhoto(): Promise<void> {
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

      const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', 0.9),
      );
      if (!blob) return;

      const item: GalleryItem = {
        id: `photo-${Date.now()}`,
        kind: 'photo',
        fileName: `IMG_${Math.floor(1000 + Math.random() * 9000)}.jpg`,
        mimeType: 'image/jpeg',
        durationMs: 0,
        orientation: this.settings.orientation,
        blob,
        thumbnailDataUrl: dataUrl,
        favorite: false,
        savedToDevice: false,
        createdAt: Date.now(),
      };
      await saveGalleryItem(item);
      this.gallery = await loadGalleryItems();
      this.selectedItem = item;
      this.updateLastClipThumbnail();
    } catch {
      // Ignore snapshot error
    }
  }

  // --- SINGLE-PASS RECORD -> SPLIT AUDIO FROM VISUALS -> OFFSET AUDIO ---
  private async startSinglePass(): Promise<void> {
    const attemptId = this.coordinator.beginSoundPass(
      this.settings.orientation,
      this.settings.lens,
    );
    this.isRecordingSinglePass = true;
    this.timerReadout.textContent = '00:00';
    this.setRecordingChrome(true);

    this.errorPill.classList.add('is-hidden');
    await this.camera.startSinglePassRecording({
      orientation: this.settings.orientation,
      lens: this.settings.lens,
      demoMode: this.settings.demoMode,
      onConfirmedStart: () => {
        if (!this.coordinator.isCurrentAttempt(attemptId) || !this.isRecordingSinglePass) {
          return;
        }
        const tick = () => {
          if (!this.isRecordingSinglePass || !this.coordinator.isCurrentAttempt(attemptId)) {
            return;
          }
          this.timerReadout.textContent = formatTimeMMSS(
            this.camera.getRecordingElapsedMs(),
          );
          this.timerRaf = requestAnimationFrame(tick);
        };
        this.timerRaf = requestAnimationFrame(tick);
      },
      onError: (msg) => {
        this.isRecordingSinglePass = false;
        this.setIdleChrome();
        this.coordinator.resetSession(this.settings.orientation, this.settings.lens);
        this.errorPill.textContent = msg;
        this.errorPill.classList.remove('is-hidden');
      },
    });
  }

  private async stopSinglePass(): Promise<void> {
    if (!this.isRecordingSinglePass) return;
    this.isRecordingSinglePass = false;
    const snap = this.coordinator.snapshot;
    const attemptId = snap.attemptId;
    this.setIdleChrome();

    try {
      const result = await this.camera.stopSinglePassRecording();
      if (!this.coordinator.isCurrentAttempt(attemptId)) return;

      this.mediaData = {
        sessionId: snap.sessionId,
        pictureBlob: result.videoBlob,
        thumbnailDataUrl: result.thumbnailDataUrl,
      };
      this.updateLastClipThumbnail(result.thumbnailDataUrl);
      await persistMediaData(this.mediaData);

      this.coordinator.beginFinalizingSound(attemptId);
      this.coordinator.completeSoundPass(attemptId, result.durationMs);
      await persistActiveManifest(this.coordinator.snapshot);

      this.isComposing = true;
      this.composePromise = this.composeFromSinglePass(
        attemptId,
        result.videoBlob,
        result.durationMs,
      );
    } catch {
      this.coordinator.resetSession(this.settings.orientation, this.settings.lens);
    }
  }

  private async composeFromSinglePass(
    attemptId: number,
    videoBlob: Blob,
    durationMs: number,
  ): Promise<void> {
    try {
      const composed = await composeEchoSyncClip({
        pictureBlob: videoBlob,
        soundDurationMs: durationMs,
        pictureDurationMs: durationMs,
        audioShiftMs: this.settings.audioShiftMs,
        orientation: this.settings.orientation,
        onProgress: (fraction, label) => {
          if (this.reviewView.isOpen()) {
            this.reviewView.setRenderProgress(true, fraction, label);
          }
        },
      });

      if (!this.coordinator.isCurrentAttempt(attemptId)) return;

      this.mediaData = {
        ...(this.mediaData ?? { sessionId: this.coordinator.snapshot.sessionId }),
        exportBlob: composed.blob,
      };
      await persistMediaData(this.mediaData);

      const newItem: GalleryItem = {
        id: `vid-${Date.now()}`,
        kind: 'video',
        fileName: composed.fileName,
        mimeType: composed.mimeType,
        durationMs: composed.durationMs,
        orientation: this.settings.orientation,
        blob: composed.blob,
        thumbnailDataUrl: this.mediaData.thumbnailDataUrl ?? null,
        favorite: false,
        savedToDevice: false,
        offsetApplied: true,
        compositionError: null,
        createdAt: Date.now(),
      };
      await saveGalleryItem(newItem);
      this.gallery = await loadGalleryItems();
      this.selectedItem = newItem;
      this.updateLastClipThumbnail();
      this.applySettingsToUI();

      if (this.reviewView.isOpen()) {
        this.reviewView.setRenderProgress(false);
        this.reviewView.renderFilmstrip(this.gallery, newItem.id);
        this.reviewView.loadGalleryItem(newItem);
      }

      if (this.settings.autoSaveClip) {
        await this.triggerDirectDownload(newItem);
      }
    } catch (err) {
      // Explicit raw fallback: mark offsetApplied=false so failure is never masked as shifted
      const reason =
        err instanceof Error ? err.message : 'Audio offset composition failed';
      const rawItem: GalleryItem = {
        id: `vid-${Date.now()}`,
        kind: 'video',
        fileName: `RAW_${Math.floor(1000 + Math.random() * 9000)}.${videoBlob.type.includes('mp4') ? 'mp4' : 'webm'}`,
        mimeType: videoBlob.type.split(';')[0] || 'video/mp4',
        durationMs,
        orientation: this.settings.orientation,
        blob: videoBlob,
        thumbnailDataUrl: this.mediaData?.thumbnailDataUrl ?? null,
        favorite: false,
        savedToDevice: false,
        offsetApplied: false,
        compositionError: reason,
        createdAt: Date.now(),
      };
      await saveGalleryItem(rawItem);
      this.gallery = await loadGalleryItems();
      this.selectedItem = rawItem;
      this.updateLastClipThumbnail();
      this.errorPill.textContent = `Offset not applied: ${reason}`;
      this.errorPill.classList.remove('is-hidden');
      if (this.reviewView.isOpen()) {
        this.reviewView.setRenderProgress(false);
        this.reviewView.renderFilmstrip(this.gallery, rawItem.id);
        this.reviewView.loadGalleryItem(rawItem);
      }
    } finally {
      this.isComposing = false;
    }
  }

  private async openViewer(): Promise<void> {
    if (this.isComposing && this.composePromise) {
      await this.composePromise;
    }

    this.gallery = await loadGalleryItems();
    const target = this.selectedItem ?? this.gallery.at(-1) ?? null;
    if (target) {
      this.selectedItem = target;
      this.reviewView.setRenderProgress(false);
      this.reviewView.renderFilmstrip(this.gallery, target.id);
      this.reviewView.loadGalleryItem(target);
      this.reviewView.show();
    }
  }

  private async triggerDirectDownload(item: GalleryItem): Promise<void> {
    const url = URL.createObjectURL(item.blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = item.fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);

    const updated: GalleryItem = { ...item, savedToDevice: true };
    await saveGalleryItem(updated);
    this.gallery = await loadGalleryItems();
    this.selectedItem = updated;

    this.reviewView.updateReceipt({
      ...this.coordinator.snapshot,
      saveStatus: 'saved',
    });
  }

  private async handleSaveOrShareActive(): Promise<void> {
    if (this.isComposing) return;
    const item = this.selectedItem ?? this.gallery.at(-1);
    if (!item) return;

    const cleanMime =
      item.mimeType.split(';')[0] || (item.kind === 'photo' ? 'image/jpeg' : 'video/mp4');
    const isMobilePlatform =
      typeof navigator !== 'undefined' &&
      (/iPad|iPhone|iPod|Android/i.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
    const file = new File([item.blob], item.fileName, { type: cleanMime });

    // On iOS/iPadOS/Android, call navigator.share({ files }) synchronously
    // inside the tap handler with ONLY `files` so iOS shows "Save Video" to Camera Roll.
    if (
      isMobilePlatform &&
      typeof navigator.share === 'function' &&
      (!navigator.canShare || navigator.canShare({ files: [file] }))
    ) {
      try {
        await navigator.share({ files: [file] });
        const updated: GalleryItem = { ...item, savedToDevice: true };
        await saveGalleryItem(updated);
        this.gallery = await loadGalleryItems();
        this.selectedItem = updated;
        this.reviewView.updateReceipt({
          ...this.coordinator.snapshot,
          saveStatus: 'saved',
        });
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
      }
    }

    await this.triggerDirectDownload(item);
  }

  private async handleDirectDownloadActive(): Promise<void> {
    if (this.isComposing && this.composePromise) {
      this.reviewView.setRenderProgress(true, 0.5, 'Finalizing MP4…');
      await this.composePromise;
      this.reviewView.setRenderProgress(false);
    }
    const item = this.selectedItem ?? this.gallery.at(-1);
    if (!item) return;
    await this.triggerDirectDownload(item);
  }

  private updateLastClipThumbnail(overrideUrl?: string): void {
    const src =
      overrideUrl ||
      this.gallery.at(-1)?.thumbnailDataUrl ||
      this.mediaData?.thumbnailDataUrl;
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
    if (!('serviceWorker' in navigator)) return;
    const register = () => {
      navigator.serviceWorker
        .register('./sw.js')
        .then((reg) => reg.update().catch(() => {}))
        .catch(() => {});
    };
    if (document.readyState === 'complete') {
      register();
    } else {
      window.addEventListener('load', register, { once: true });
    }
  }
}

const app = new EchoSyncCameraApp();
void app.init();
