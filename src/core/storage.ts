import type { MediaStoreData, SessionManifest, SessionSettings } from './types';

const DB_NAME = 'echosync-pwa-db';
const DB_VERSION = 2;
const STORE_MANIFEST = 'manifest';
const STORE_MEDIA = 'media';
const STORE_GALLERY = 'gallery';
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
    // Ignore storage quota errors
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
      if (!db.objectStoreNames.contains(STORE_GALLERY)) {
        db.createObjectStore(STORE_GALLERY, { keyPath: 'id' });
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

async function idbPut<T>(store: string, key: string | null, value: T): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const os = tx.objectStore(store);
    const req = key !== null ? os.put(value, key) : os.put(value);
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

export interface GalleryItem {
  id: string;
  kind: 'video' | 'photo';
  fileName: string;
  mimeType: string;
  durationMs: number;
  orientation: 'portrait' | 'landscape';
  blob: Blob;
  thumbnailDataUrl: string | null;
  favorite: boolean;
  savedToDevice: boolean;
  offsetApplied?: boolean;
  compositionError?: string | null;
  createdAt: number;
}

export type LastClipRecord = GalleryItem;

export async function saveGalleryItem(item: GalleryItem): Promise<void> {
  await idbPut(STORE_GALLERY, null, item);
  // Keep latest 20 items to prevent unbounded storage growth
  const all = await loadGalleryItems();
  if (all.length > 20) {
    const excess = all.slice(0, all.length - 20);
    for (const old of excess) {
      await idbDelete(STORE_GALLERY, old.id);
    }
  }
}

export async function loadGalleryItems(): Promise<GalleryItem[]> {
  try {
    const db = await openDb();
    const items = await new Promise<GalleryItem[]>((resolve, reject) => {
      const tx = db.transaction(STORE_GALLERY, 'readonly');
      const req = tx.objectStore(STORE_GALLERY).getAll();
      req.onsuccess = () => resolve((req.result as GalleryItem[]) ?? []);
      req.onerror = () => reject(req.error);
    });
    return items.sort((a, b) => a.createdAt - b.createdAt);
  } catch {
    return [];
  }
}

export async function deleteGalleryItem(id: string): Promise<void> {
  await idbDelete(STORE_GALLERY, id);
}

export async function persistLastClip(record: GalleryItem): Promise<void> {
  await saveGalleryItem(record);
}

export async function loadLastClip(): Promise<GalleryItem | null> {
  const items = await loadGalleryItems();
  return items.at(-1) ?? null;
}

export async function deleteDraftData(): Promise<void> {
  await Promise.all([
    idbDelete(STORE_MANIFEST, 'active'),
    idbDelete(STORE_MEDIA, 'active'),
  ]);
}

export async function deleteLocalExportData(): Promise<void> {
  const items = await loadGalleryItems();
  await Promise.all(items.map((item) => idbDelete(STORE_GALLERY, item.id)));
  const activeMedia = await loadMediaData();
  if (activeMedia?.exportBlob) {
    const { exportBlob: _removed, ...rest } = activeMedia;
    await persistMediaData(rest);
  }
}
