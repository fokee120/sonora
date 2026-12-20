import { getDB } from './db.js';

/**
 * Library JSON export/import — the migration vehicle into the local-only
 * iOS app, where cloud sync does not exist.
 *
 * The download backup (offline/downloadBackup.ts) covers downloaded audio
 * + track records only. This covers the rest: playlists, favorites,
 * history, albums, artists, listening preferences, appearance/EQ/playback
 * settings. Schema reuses the cloud-sync Collections shape
 * (tracks/playlists/favorites/history/albums/artists/preferences).
 *
 * Export on the PWA/web build, import in the IPA (Settings → General).
 * Import merges by id (incoming wins) and never deletes local rows.
 */

export interface LibraryBackup {
  format: 'sonora-library';
  version: 1;
  exportedAt: number;
  collections: {
    tracks: Record<string, any>;
    playlists: Record<string, any>;
    favorites: Record<string, any>;
    history: Record<string, any>;
    albums: Record<string, any>;
    artists: Record<string, any>;
    preferences: Record<string, any>;
  };
  settings: Record<string, any>;
  localStorage: Record<string, string>;
}

const COLLECTION_STORES = ['tracks', 'playlists', 'favorites', 'history', 'albums', 'artists'] as const;

/** Settings-store keys worth migrating (not caches, not cloud state). */
const SETTING_KEYS = [
  'sonora:account:preferences',
  'podcasts:followed',
];
const SETTING_PREFIXES = ['weekly-snapshots:'];

/** localStorage keys worth migrating. AI settings (API key) deliberately excluded. */
const LOCAL_STORAGE_KEYS = [
  'sonora:appearance:v1',
  'sonora:equalizer:v1',
  'sonora:crossfade:v1',
  'sonora:silent-pause-enabled',
  'sonora:fullscreen-video',
  'sonora:published-theme:v2',
  'sonora:recent-searches',
  'playlist-sort',
  'sonora:album-sort',
  'sonora:library-layout',
  'sonora:liked-playlist-sort',
];

export async function createLibraryBackup(): Promise<LibraryBackup> {
  const db = await getDB();
  const tx = db.transaction([...COLLECTION_STORES, 'settings'], 'readonly');
  const collections = {} as LibraryBackup['collections'];
  for (const store of COLLECTION_STORES) {
    const rows = await tx.objectStore(store).getAll();
    collections[store] = Object.fromEntries(
      rows.map((row: any) => [store === 'favorites' ? row.trackId : row.id, row]),
    );
  }
  const settingsRows = await tx.objectStore('settings').getAll();
  await tx.done;
  const settings: Record<string, any> = {};
  let preferences: any;
  for (const row of settingsRows) {
    if (row.key === 'sonora:account:preferences') preferences = row.value;
    if (SETTING_KEYS.includes(row.key) || SETTING_PREFIXES.some((prefix) => row.key.startsWith(prefix))) {
      settings[row.key] = row.value;
    }
  }
  collections.preferences = preferences ? { listening: preferences } : {};
  const local: Record<string, string> = {};
  for (const key of LOCAL_STORAGE_KEYS) {
    try {
      const value = localStorage.getItem(key);
      if (value !== null) local[key] = value;
    } catch { /* storage unavailable */ }
  }
  return {
    format: 'sonora-library',
    version: 1,
    exportedAt: Date.now(),
    collections,
    settings,
    localStorage: local,
  };
}

export interface LibraryImportResult {
  tracks: number;
  playlists: number;
  favorites: number;
  history: number;
  albums: number;
  artists: number;
}

export async function importLibraryBackup(data: unknown): Promise<LibraryImportResult> {
  const backup = data as Partial<LibraryBackup> | null;
  if (!backup || backup.format !== 'sonora-library' || backup.version !== 1
    || !backup.collections || typeof backup.collections !== 'object') {
    throw new Error('That file is not a Sonora library backup.');
  }
  const db = await getDB();
  const tx = db.transaction([...COLLECTION_STORES, 'settings'], 'readwrite');
  const result = { tracks: 0, playlists: 0, favorites: 0, history: 0, albums: 0, artists: 0 };
  for (const store of COLLECTION_STORES) {
    const rows = backup.collections[store];
    if (!rows || typeof rows !== 'object') continue;
    const objectStore = tx.objectStore(store);
    for (const row of Object.values(rows)) {
      if (!row || typeof row !== 'object') continue;
      const key = store === 'favorites' ? (row as any).trackId : (row as any).id;
      if (typeof key !== 'string' || !key) continue;
      await objectStore.put(row as any);
      result[store]++;
    }
  }
  const settingsStore = tx.objectStore('settings');
  const settings = backup.settings && typeof backup.settings === 'object' ? backup.settings : {};
  for (const [key, value] of Object.entries(settings)) {
    if (!SETTING_KEYS.includes(key) && !SETTING_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    await settingsStore.put({ key, value, updatedAt: Date.now() });
  }
  const listening = backup.collections.preferences?.listening;
  if (listening && !('sonora:account:preferences' in settings)) {
    await settingsStore.put({ key: 'sonora:account:preferences', value: listening, updatedAt: Date.now() });
  }
  await tx.done;
  if (backup.localStorage && typeof backup.localStorage === 'object') {
    for (const key of LOCAL_STORAGE_KEYS) {
      const value = backup.localStorage[key];
      if (typeof value === 'string') {
        try { localStorage.setItem(key, value); } catch { /* storage unavailable */ }
      }
    }
  }
  window.dispatchEvent(new Event('sonora:cloud-library-changed'));
  window.dispatchEvent(new Event('sonora:history-changed'));
  window.dispatchEvent(new Event('sonora:preferences-changed'));
  window.dispatchEvent(new Event('sonora:library-local-changed'));
  return result;
}

export const libraryBackupFilename = 'Sonora-library.json';
