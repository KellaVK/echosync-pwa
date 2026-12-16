import type { MediaStoreData, SessionManifest, SessionSettings } from './types';

const DB_NAME = 'echosync-pwa-db';
const DB_VERSION = 1;
const STORE_MANIFEST = 'manifest';
const STORE_MEDIA = 'media';
const SETTINGS_KEY = 'echosync-settings-v2';

export const DEFAULT_SETTINGS: SessionSettings = {
  orientation: 'portrait',
  showGrid: false,
  cueModality: 'visual',
  lens: '1x',
  framingNoteDismissed: true,
  demoMode: false,
  audioShiftMs: 1500,
  pass2AudioPlayback: false,
  autoSaveClip: false,
};

export function loadSettings(): SessionSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<SessionSettings>;
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: SessionSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors on private browsing
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_MANIFEST)) {
        db.createObjectStore(STORE_MANIFEST);
      }
      if (!db.objectStoreNames.contains(STORE_MEDIA)) {
        db.createObjectStore(STORE_MEDIA);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet<T>(store: string, key: string): Promise<T | null> {
  try {
    const db = await openDb();
    return await new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).get(key);
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

async function idbPut<T>(store: string, key: string, value: T): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const req = tx.objectStore(store).put(value, key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function idbDelete(store: string, key: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const req = tx.objectStore(store).delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function persistActiveManifest(manifest: SessionManifest): Promise<void> {
  await idbPut(STORE_MANIFEST, 'active', manifest);
}

export async function loadActiveManifest(): Promise<SessionManifest | null> {
  return idbGet<SessionManifest>(STORE_MANIFEST, 'active');
}

export async function persistMediaData(data: MediaStoreData): Promise<void> {
  await idbPut(STORE_MEDIA, 'active', data);
}

export async function loadMediaData(): Promise<MediaStoreData | null> {
  return idbGet<MediaStoreData>(STORE_MEDIA, 'active');
}

export interface LastClipRecord {
  sessionId: string;
  fileName: string;
  mimeType: string;
  durationMs: number;
  orientation: 'portrait' | 'landscape';
  blob: Blob;
  thumbnailDataUrl: string | null;
  savedToDevice: boolean;
  createdAt: number;
}

export async function persistLastClip(record: LastClipRecord): Promise<void> {
  await idbPut(STORE_MEDIA, 'lastClip', record);
}

export async function loadLastClip(): Promise<LastClipRecord | null> {
  return idbGet<LastClipRecord>(STORE_MEDIA, 'lastClip');
}

export async function deleteDraftData(): Promise<void> {
  await Promise.all([
    idbDelete(STORE_MANIFEST, 'active'),
    idbDelete(STORE_MEDIA, 'active'),
  ]);
}

export async function deleteLocalExportData(): Promise<void> {
  await idbDelete(STORE_MEDIA, 'lastClip');
  const activeMedia = await loadMediaData();
  if (activeMedia?.exportBlob) {
    const { exportBlob: _removed, ...rest } = activeMedia;
    await persistMediaData(rest);
  }
}

export async function discardRawTakesKeepExport(): Promise<void> {
  const activeMedia = await loadMediaData();
  if (!activeMedia) return;
  await persistMediaData({
    sessionId: activeMedia.sessionId,
    exportBlob: activeMedia.exportBlob,
    thumbnailDataUrl: activeMedia.thumbnailDataUrl,
  });
}
