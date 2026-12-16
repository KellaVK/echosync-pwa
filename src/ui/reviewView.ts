import type { GalleryItem } from '../core/storage';
import { formatTimeMMSS } from '../core/timing';
import type { SessionManifest } from '../core/types';

export interface ReviewCallbacks {
  onBackToCamera: () => void;
  onSaveClip: () => Promise<void>;
  onDownloadClip: () => Promise<void>;
  onSelectGalleryItem: (item: GalleryItem) => void;
  onToggleFavorite: (item: GalleryItem) => Promise<void>;
  onDeleteItem: (item: GalleryItem) => Promise<void>;
  onDeleteAllItems: () => Promise<void>;
}

function formatPhotoDateParts(timestamp: number): { day: string; time: string } {
  const date = new Date(timestamp);
  const now = new Date();
  const isToday =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const day = isToday
    ? 'Today'
    : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const time = date.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
  return { day, time };
}

export class ReviewView {
  private screen = document.getElementById('review-screen') as HTMLElement;
  private header = document.getElementById('review-header') as HTMLElement;
  private subbar = document.querySelector('.photos-subbar') as HTMLElement;
  private controls = document.getElementById('review-controls') as HTMLElement;
  private exitAudienceBtn = document.getElementById('btn-exit-audience') as HTMLButtonElement;
  private audienceBtn = document.getElementById('btn-audience-view') as HTMLButtonElement;
  private doneBtn = document.getElementById('btn-review-done') as HTMLButtonElement;

  private dateTitleEl = document.getElementById('photos-date-title') as HTMLElement;
  private dateTimeEl = document.getElementById('photos-date-time') as HTMLElement;
  private badgeBtn = document.getElementById('btn-photos-badge') as HTMLButtonElement;
  private badgeIconEl = document.getElementById('photos-badge-icon') as unknown as SVGElement;
  private badgeTextEl = document.getElementById('photos-badge-text') as HTMLElement;
  private moreBtn = document.getElementById('btn-photos-more') as HTMLButtonElement;
  private deleteDialog = document.getElementById('dialog-delete-item') as HTMLDialogElement;
  private deleteTitleEl = document.getElementById('delete-item-title') as HTMLElement;
  private deleteOneBtn = document.getElementById('btn-confirm-delete-one') as HTMLButtonElement;
  private deleteAllBtn = document.getElementById('btn-confirm-delete-all') as HTMLButtonElement;

  private videoEl = document.getElementById('review-video') as HTMLVideoElement;
  private photoEl = document.getElementById('review-photo') as HTMLImageElement;
  private audioEl = document.getElementById('review-audio') as HTMLAudioElement;
  private scrubRow = document.getElementById('review-scrub-row') as HTMLElement;
  private playBtn = document.getElementById('btn-review-play') as HTMLButtonElement;
  private playIcon = document.getElementById('review-play-icon') as unknown as SVGElement;
  private scrubber = document.getElementById('review-scrubber') as HTMLElement;
  private scrubFill = document.getElementById('review-scrub-fill') as HTMLElement;
  private timeEl = document.getElementById('review-time') as HTMLElement;
  private filmstripEl = document.getElementById('photos-filmstrip') as HTMLElement;

  private saveBtn = document.getElementById('btn-save-clip') as HTMLButtonElement;
  private heartBtn = document.getElementById('btn-photos-heart') as HTMLButtonElement;
  private infoBtn = document.getElementById('btn-photos-info') as HTMLButtonElement;
  private trashBtn = document.getElementById('btn-photos-trash') as HTMLButtonElement;
  private infoCardEl = document.getElementById('photos-info-card') as HTMLElement;
  private infoFilenameEl = document.getElementById('info-filename') as HTMLElement;
  private infoSpecsEl = document.getElementById('info-specs') as HTMLElement;
  private infoDlBtn = document.getElementById('btn-info-download') as HTMLButtonElement;
  private receiptEl = document.getElementById('save-receipt') as HTMLElement;

  private videoUrl: string | null = null;
  private photoUrl: string | null = null;
  private audioUrl: string | null = null;
  private dualTrackMode = false;
  private durationMs = 0;
  private audioDelaySec = 0;
  private rafId: number | null = null;
  private activeItem: GalleryItem | null = null;
  private galleryCount = 0;
  private callbacks: ReviewCallbacks;

  constructor(callbacks: ReviewCallbacks) {
    this.callbacks = callbacks;
    this.bindEvents();
  }

  private bindEvents(): void {
    this.doneBtn.addEventListener('click', () => {
      this.pause();
      this.hide();
      this.callbacks.onBackToCamera();
    });

    this.audienceBtn.addEventListener('click', () => this.setAudienceMode(true));
    this.exitAudienceBtn.addEventListener('click', () => this.setAudienceMode(false));

    const togglePlay = () => {
      if (this.videoEl.classList.contains('is-hidden')) {
        // Photo tap toggles clean chrome
        this.setAudienceMode(this.exitAudienceBtn.classList.contains('is-hidden'));
        return;
      }
      if (this.videoEl.paused) {
        if (this.getCurrentMs() >= this.durationMs - 80) {
          this.seekTo(0);
        }
        void this.play();
      } else {
        this.pause();
      }
    };

    this.videoEl.addEventListener('click', togglePlay);
    this.photoEl.addEventListener('click', togglePlay);
    this.playBtn.addEventListener('click', togglePlay);
    this.badgeBtn.addEventListener('click', togglePlay);

    const scrubPointer = (clientX: number) => {
      const rect = this.scrubber.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      this.seekTo(ratio * this.durationMs);
    };

    let dragging = false;
    this.scrubber.addEventListener('pointerdown', (e) => {
      dragging = true;
      this.scrubber.setPointerCapture(e.pointerId);
      scrubPointer(e.clientX);
    });
    this.scrubber.addEventListener('pointermove', (e) => {
      if (dragging) scrubPointer(e.clientX);
    });
    this.scrubber.addEventListener('pointerup', () => {
      dragging = false;
    });

    this.saveBtn.addEventListener('click', () => {
      void this.callbacks.onSaveClip();
    });

    this.moreBtn.addEventListener('click', () => {
      const open = !this.infoCardEl.classList.contains('is-hidden');
      this.toggleInfoCard(!open);
    });

    this.infoBtn.addEventListener('click', () => {
      const open = !this.infoCardEl.classList.contains('is-hidden');
      this.toggleInfoCard(!open);
    });

    this.infoDlBtn.addEventListener('click', async () => {
      await this.callbacks.onDownloadClip();
      this.toggleInfoCard(false);
    });

    this.heartBtn.addEventListener('click', async () => {
      if (!this.activeItem) return;
      await this.callbacks.onToggleFavorite(this.activeItem);
    });

    this.trashBtn.addEventListener('click', () => {
      if (!this.activeItem && this.galleryCount === 0) return;
      const isPhoto = this.activeItem?.kind === 'photo';
      this.deleteTitleEl.textContent = isPhoto ? 'Delete Photo?' : 'Delete Video?';
      this.deleteOneBtn.textContent = isPhoto ? 'Delete Photo' : 'Delete Video';
      this.deleteAllBtn.classList.toggle('is-hidden', this.galleryCount <= 1);
      this.deleteDialog.showModal();
    });

    this.deleteDialog.addEventListener('close', () => {
      const choice = this.deleteDialog.returnValue;
      this.deleteDialog.returnValue = '';
      if (choice === 'delete-one' && this.activeItem) {
        void this.callbacks.onDeleteItem(this.activeItem);
      } else if (choice === 'delete-all') {
        void this.callbacks.onDeleteAllItems();
      }
    });

    this.videoEl.addEventListener('ended', () => {
      this.pause();
    });
  }

  private toggleInfoCard(show: boolean): void {
    this.infoCardEl.classList.toggle('is-hidden', !show);
    this.infoBtn.classList.toggle('info-active', show);
    this.infoBtn.setAttribute('aria-pressed', String(show));
  }

  setAudienceMode(enabled: boolean): void {
    this.header.classList.toggle('is-hidden', enabled);
    this.subbar.classList.toggle('is-hidden', enabled);
    this.controls.classList.toggle('is-hidden', enabled);
    this.exitAudienceBtn.classList.toggle('is-hidden', !enabled);
    if (enabled) this.toggleInfoCard(false);
  }

  renderFilmstrip(items: GalleryItem[], activeId: string | null): void {
    this.galleryCount = items.length;
    this.filmstripEl.innerHTML = '';
    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `filmstrip-item${item.id === activeId ? ' is-active' : ''}`;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(item.id === activeId));
      btn.setAttribute('aria-label', `${item.kind} ${item.fileName}`);

      if (item.thumbnailDataUrl) {
        const img = document.createElement('img');
        img.src = item.thumbnailDataUrl;
        img.alt = '';
        btn.appendChild(img);
      }

      btn.addEventListener('click', () => {
        this.callbacks.onSelectGalleryItem(item);
      });
      this.filmstripEl.appendChild(btn);
    }

    const activeEl = this.filmstripEl.querySelector('.filmstrip-item.is-active');
    activeEl?.scrollIntoView({ inline: 'center', block: 'nearest' });
  }

  loadGalleryItem(item: GalleryItem): void {
    this.activeItem = item;
    const { day, time } = formatPhotoDateParts(item.createdAt);
    this.dateTitleEl.textContent = day;
    this.dateTimeEl.textContent = time;

    this.heartBtn.setAttribute('aria-pressed', String(item.favorite));
    const heartPath = this.heartBtn.querySelector('path');
    if (heartPath) {
      heartPath.setAttribute('fill', item.favorite ? 'currentColor' : 'none');
    }

    this.infoFilenameEl.textContent = item.fileName;
    const dims = item.orientation === 'portrait' ? '720 × 1280' : '1280 × 720';
    this.infoSpecsEl.textContent =
      item.kind === 'photo'
        ? `${dims} · JPEG`
        : `${dims} · 30 fps · ${formatTimeMMSS(item.durationMs)}`;

    if (item.kind === 'photo') {
      this.pause();
      this.revokeUrls();
      this.videoEl.classList.add('is-hidden');
      this.photoEl.classList.remove('is-hidden');
      this.photoUrl = URL.createObjectURL(item.blob);
      this.photoEl.src = this.photoUrl;
      this.scrubRow.classList.add('is-hidden');
      this.badgeIconEl.classList.add('is-hidden');
      this.badgeTextEl.textContent = 'PHOTO';
      this.receiptEl.classList.add('is-hidden');
      return;
    }

    this.badgeIconEl.classList.remove('is-hidden');

    this.loadSources({
      manifest: {
        version: 1,
        sessionId: item.id,
        stage: 'review',
        attemptId: 1,
        orientation: item.orientation,
        lens: '1x',
        hasSoundTake: true,
        hasPictureTake: true,
        hasExport: true,
        soundDurationMs: item.durationMs,
        pictureDurationMs: item.durationMs,
        markers: [],
        exportMimeType: item.mimeType,
        exportFileName: item.fileName,
        saveStatus: item.savedToDevice ? 'saved' : 'none',
        interruptionNote:
          item.offsetApplied === false
            ? `Offset not applied: ${item.compositionError || 'audio composition failed'}`
            : null,
        updatedAt: item.createdAt,
      },
      exportBlob: item.blob,
    });
  }

  loadSources(params: {
    manifest: SessionManifest | null;
    exportBlob?: Blob;
    pictureBlob?: Blob;
    soundBlob?: Blob;
    audioShiftMs?: number;
  }): void {
    this.pause();
    this.revokeUrls();

    this.photoEl.classList.add('is-hidden');
    this.videoEl.classList.remove('is-hidden');
    this.scrubRow.classList.remove('is-hidden');
    this.badgeIconEl.classList.remove('is-hidden');

    this.durationMs = params.manifest?.soundDurationMs || 0;
    this.audioDelaySec = Math.max(0, (params.audioShiftMs ?? 0) / 1000);
    this.badgeTextEl.textContent = formatTimeMMSS(this.durationMs);

    if (params.exportBlob) {
      this.dualTrackMode = false;
      this.videoUrl = URL.createObjectURL(params.exportBlob);
      this.videoEl.src = this.videoUrl;
      this.videoEl.muted = false;
      this.audioEl.removeAttribute('src');
    } else if (params.pictureBlob && params.soundBlob) {
      this.dualTrackMode = true;
      this.videoUrl = URL.createObjectURL(params.pictureBlob);
      this.audioUrl = URL.createObjectURL(params.soundBlob);
      this.videoEl.src = this.videoUrl;
      this.videoEl.muted = true;
      this.audioEl.src = this.audioUrl;
    }

    this.videoEl.onloadedmetadata = () => {
      if (this.durationMs <= 0 && Number.isFinite(this.videoEl.duration)) {
        this.durationMs = Math.round(this.videoEl.duration * 1000);
      }
      this.badgeTextEl.textContent = formatTimeMMSS(this.durationMs);
      this.updateTimeUI();
    };

    this.updateReceipt(params.manifest);
    this.updateTimeUI();
  }

  show(): void {
    this.setAudienceMode(false);
    this.toggleInfoCard(false);
    this.screen.classList.remove('is-hidden');
  }

  hide(): void {
    this.pause();
    this.toggleInfoCard(false);
    this.screen.classList.add('is-hidden');
  }

  isOpen(): boolean {
    return !this.screen.classList.contains('is-hidden');
  }

  setRenderProgress(active: boolean, fraction = 0, label = 'Preparing video…'): void {
    this.saveBtn.disabled = active;
    this.infoDlBtn.disabled = active;
    if (active) {
      this.receiptEl.classList.remove('is-hidden', 'is-error');
      const pct = Math.max(5, Math.min(99, Math.round(fraction * 100)));
      this.receiptEl.textContent = `${label} ${pct}%`;
    } else if (this.receiptEl.textContent?.includes('%')) {
      this.receiptEl.classList.add('is-hidden');
    }
  }

  updateReceipt(manifest: SessionManifest | null): void {
    if (!manifest) {
      this.receiptEl.classList.add('is-hidden');
      return;
    }

    if (manifest.interruptionNote) {
      this.receiptEl.classList.remove('is-hidden');
      this.receiptEl.classList.add('is-error');
      this.receiptEl.textContent = manifest.interruptionNote;
    } else if (manifest.saveStatus === 'saved') {
      this.receiptEl.classList.remove('is-hidden', 'is-error');
      this.receiptEl.textContent = 'Saved';
    } else if (manifest.saveStatus === 'failed') {
      this.receiptEl.classList.remove('is-hidden');
      this.receiptEl.classList.add('is-error');
      this.receiptEl.textContent = 'Save failed';
    } else {
      this.receiptEl.classList.add('is-hidden');
    }
  }

  private getCurrentMs(): number {
    return Math.round(this.videoEl.currentTime * 1000);
  }

  private seekTo(ms: number): void {
    const clampedSec = Math.max(0, Math.min(this.durationMs / 1000, ms / 1000));
    if (Number.isFinite(clampedSec)) {
      this.videoEl.currentTime = clampedSec;
      if (this.dualTrackMode && this.audioEl.src) {
        this.audioEl.currentTime = Math.max(0, clampedSec - this.audioDelaySec);
      }
    }
    this.updateTimeUI();
  }

  private async play(): Promise<void> {
    try {
      if (this.dualTrackMode && this.audioEl.src) {
        await this.videoEl.play();
        if (this.videoEl.currentTime >= this.audioDelaySec) {
          this.audioEl.currentTime = this.videoEl.currentTime - this.audioDelaySec;
          await this.audioEl.play();
        }
      } else {
        await this.videoEl.play();
      }
      this.setPlayIcon(true);
      this.startProgressLoop();
    } catch {
      this.pause();
    }
  }

  pause(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (!this.videoEl.paused) this.videoEl.pause();
    if (this.dualTrackMode && !this.audioEl.paused) this.audioEl.pause();
    this.setPlayIcon(false);
  }

  private startProgressLoop(): void {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    const loop = () => {
      const current = this.getCurrentMs();
      this.updateTimeUI();

      if (this.dualTrackMode && this.audioEl.src) {
        const expectedAudio = Math.max(0, this.videoEl.currentTime - this.audioDelaySec);
        if (this.videoEl.currentTime >= this.audioDelaySec && this.audioEl.paused && !this.videoEl.paused) {
          this.audioEl.currentTime = expectedAudio;
          void this.audioEl.play().catch(() => {});
        } else if (!this.audioEl.paused && Math.abs(this.audioEl.currentTime - expectedAudio) > 0.08) {
          this.audioEl.currentTime = expectedAudio;
        }
      }

      if (this.durationMs > 0 && current >= this.durationMs) {
        this.pause();
        this.seekTo(this.durationMs);
        return;
      }

      if (!this.videoEl.paused) {
        this.rafId = requestAnimationFrame(loop);
      }
    };
    this.rafId = requestAnimationFrame(loop);
  }

  private updateTimeUI(): void {
    const cur = this.getCurrentMs();
    const total = Math.max(1, this.durationMs);
    const pct = Math.max(0, Math.min(100, (cur / total) * 100));
    this.scrubFill.style.width = `${pct}%`;
    this.scrubber.setAttribute('aria-valuenow', String(Math.round(pct)));
    this.timeEl.textContent = formatTimeMMSS(cur);
  }

  private setPlayIcon(playing: boolean): void {
    this.playIcon.innerHTML = playing
      ? '<rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor"/><rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor"/>'
      : '<path d="M7 5l12 7-12 7V5z" fill="currentColor" />';
  }

  private revokeUrls(): void {
    if (this.videoUrl) {
      URL.revokeObjectURL(this.videoUrl);
      this.videoUrl = null;
    }
    if (this.photoUrl) {
      URL.revokeObjectURL(this.photoUrl);
      this.photoUrl = null;
    }
    if (this.audioUrl) {
      URL.revokeObjectURL(this.audioUrl);
      this.audioUrl = null;
    }
  }
}
