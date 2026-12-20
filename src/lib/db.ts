import { openDB, DBSchema, IDBPDatabase } from 'idb';
import {
  Track,
  Album,
  Artist,
  Playlist,
  DownloadState,
  AudioBlobRecord,
  ArtworkRecord,
} from '../types/index.js';

export interface HistoryItem {
  track?: Track;
  id: string; // timestamp_trackId
  trackId: string;
  playedAt: number;
}

export interface FavoriteItem {
  trackId: string;
  addedAt: number;
}

export interface SettingItem {
  key: string;
  value: any;
  updatedAt: number;
}

export interface MusicDBSchema extends DBSchema {
  autoAudio: { key: string; value: { trackId: string; size: number; cachedAt: number; lastPlayedAt: number; asset?: string; expires?: number } };
  tracks: {
    key: string;
    value: Track;
    indexes: { 'by-artist': string; 'by-album': string };
  };
  albums: {
    key: string;
    value: Album;
    indexes: { 'by-artist': string };
  };
  artists: {
    key: string;
    value: Artist;
    indexes: { 'by-name': string };
  };
  playlists: {
    key: string;
    value: Playlist;
    indexes: { 'by-updated': number };
  };
  downloads: {
    key: string; // trackId
    value: DownloadState;
    indexes: { 'by-status': string; 'by-downloaded': number };
  };
  audioBlobs: {
    key: string; // trackId
    value: AudioBlobRecord;
  };
  artworks: {
    key: string; // url or trackId
    value: ArtworkRecord;
  };
  settings: {
    key: string;
    value: SettingItem;
  };
  history: {
    key: string;
    value: HistoryItem;
    indexes: { 'by-playedAt': number };
  };
  favorites: {
    key: string;
    value: FavoriteItem;
    indexes: { 'by-addedAt': number };
  };
}

type StoreName = 'autoAudio' | 'tracks' | 'albums' | 'artists' | 'playlists' | 'downloads' | 'audioBlobs' | 'artworks' | 'settings' | 'history' | 'favorites';

const DB_NAME = 'personal-music-player-db';
const DB_VERSION = 2;

let dbPromise: Promise<IDBPDatabase<MusicDBSchema>> | null = null;
let expectedCloudOwner: string | null | undefined;

export function getDB(): Promise<IDBPDatabase<MusicDBSchema>> {
  if (!dbPromise) {
    dbPromise = openDB<MusicDBSchema>(DB_NAME, DB_VERSION, {
      upgrade(db, oldVersion, newVersion, transaction) {
        if (oldVersion < 1) {
          // Tracks
          const trackStore = db.createObjectStore('tracks', { keyPath: 'id' });
          trackStore.createIndex('by-artist', 'artist');
          trackStore.createIndex('by-album', 'album');

          // Albums
          const albumStore = db.createObjectStore('albums', { keyPath: 'id' });
          albumStore.createIndex('by-artist', 'artist');

          // Artists
          const artistStore = db.createObjectStore('artists', { keyPath: 'id' });
          artistStore.createIndex('by-name', 'name');

          // Playlists
          const playlistStore = db.createObjectStore('playlists', { keyPath: 'id' });
          playlistStore.createIndex('by-updated', 'updatedAt');

          // Downloads state
          const downloadStore = db.createObjectStore('downloads', { keyPath: 'trackId' });
          downloadStore.createIndex('by-status', 'status');
          downloadStore.createIndex('by-downloaded', 'downloadedAt');

          // Audio Blobs (raw binary Blobs, never base64)
          db.createObjectStore('audioBlobs', { keyPath: 'trackId' });

          // Artworks
          db.createObjectStore('artworks', { keyPath: 'id' });

          // Settings
          db.createObjectStore('settings', { keyPath: 'key' });

          // Play history
          const historyStore = db.createObjectStore('history', { keyPath: 'id' });
          historyStore.createIndex('by-playedAt', 'playedAt');

          // Favorites
          const favoritesStore = db.createObjectStore('favorites', { keyPath: 'trackId' });
          favoritesStore.createIndex('by-addedAt', 'addedAt');
        }
        if (oldVersion < 2) db.createObjectStore('autoAudio', { keyPath: 'trackId' });
      },
    });
  }
  return dbPromise;
}

export function setLibraryWriteOwner(owner: string | null) {
  expectedCloudOwner = owner;
}

export async function assertLibraryWriteOwner(tx: any) {
  if (expectedCloudOwner === undefined) {
    if (typeof window === 'undefined') return;
    const owner = await tx.objectStore('settings').get('cloud:owner');
    expectedCloudOwner = owner?.value ?? null;
    return;
  }
  const owner = await tx.objectStore('settings').get('cloud:owner');
  if ((owner?.value ?? null) === expectedCloudOwner) return;
  try { tx.abort(); } catch { /* The transaction may already have completed. */ }
  await tx.done.catch(() => undefined);
  throw new Error('Your Sonora account changed in another tab. Reopen this page before editing.');
}

// Tie the account check to the same IndexedDB transaction as the write. A
// separate check would leave a race where another tab switches owners between
// the check and a stale tab's queued write.
export async function writeAccountLibrary<T>(stores: StoreName[], write: (tx: any) => Promise<T>): Promise<T> {
  const db = await getDB();
  if (expectedCloudOwner === undefined && typeof window !== 'undefined') {
    const owner = await db.get('settings', 'cloud:owner');
    expectedCloudOwner = owner?.value ?? null;
  }
  const expectedOwner = expectedCloudOwner;
  const transactionStores: StoreName[] = expectedOwner === undefined
    ? stores
    : [...new Set([...stores, 'settings' as StoreName])];
  const tx = db.transaction(transactionStores, 'readwrite');
  try {
    await assertLibraryWriteOwner(tx);
    const result = await write(tx);
    await tx.done;
    return result;
  } catch (error) {
    try { tx.abort(); } catch { /* The transaction may already have completed. */ }
    await tx.done.catch(() => undefined);
    throw error;
  }
}

// ------------------------------------------------
// Database Access Helpers
// ------------------------------------------------

export const dbService = {
  // Tracks
  async saveTracks(tracks: Track[]): Promise<void> {
    await writeAccountLibrary(['tracks'], async tx => {
      for (const track of tracks) await tx.objectStore('tracks').put(track);
    });
  },

  async getTrack(id: string): Promise<Track | undefined> {
    const db = await getDB();
    return db.get('tracks', id);
  },

  async getAllTracks(): Promise<Track[]> {
    const db = await getDB();
    return db.getAll('tracks');
  },

  // Albums
  async saveAlbums(albums: Album[]): Promise<void> {
    await writeAccountLibrary(['albums'], async tx => {
      for (const album of albums) await tx.objectStore('albums').put(album);
    });
  },

  async getAllAlbums(): Promise<Album[]> {
    const db = await getDB();
    return db.getAll('albums');
  },

  async deleteAlbum(id: string): Promise<void> {
    await dbService.removeLibraryItems('albums', [id]);
  },

  // Artists
  async saveArtists(artists: Artist[]): Promise<void> {
    await writeAccountLibrary(['artists'], async tx => {
      for (const artist of artists) await tx.objectStore('artists').put(artist);
    });
  },

  async setArtistFollowing(artist: Artist, following: boolean): Promise<Artist | undefined> {
    return writeAccountLibrary(['artists'], async tx => {
      const store = tx.objectStore('artists');
      const current = await store.get(artist.id);
      if (!following && !current) return undefined;
      const updated = { ...artist, ...current, artworkUrl: artist.artworkUrl || current?.artworkUrl };
      if (following) updated.followedAt = current?.followedAt ?? Date.now();
      else delete updated.followedAt;
      await store.put(updated);
      return updated;
    });
  },

  async getAllArtists(): Promise<Artist[]> {
    const db = await getDB();
    return db.getAll('artists');
  },

  // Audio Blobs
  async saveAudioBlob(trackId: string, blob: Blob, mimeType = 'audio/mpeg'): Promise<void> {
    const db = await getDB();
    await db.put('audioBlobs', {
      trackId,
      blob,
      mimeType,
      size: blob.size,
      cachedAt: Date.now(),
    });
  },

  async getAudioBlob(trackId: string): Promise<Blob | null> {
    const db = await getDB();
    const record = await db.get('audioBlobs', trackId);
    return record?.blob || null;
  },

  async removeAudioBlob(trackId: string): Promise<void> {
    const db = await getDB();
    await db.delete('audioBlobs', trackId);
  },

  async hasAudioBlob(trackId: string): Promise<boolean> {
    const db = await getDB();
    const count = await db.count('audioBlobs', trackId);
    return count > 0;
  },

  // Downloads Metadata
  async saveDownloadState(download: DownloadState): Promise<void> {
    await writeAccountLibrary(['downloads'], tx => tx.objectStore('downloads').put(download));
    if (download.status === 'completed') window.dispatchEvent(new CustomEvent('sonora:download-complete', {detail: download.trackId}));
  },

  async getDownloadState(trackId: string): Promise<DownloadState | undefined> {
    const db = await getDB();
    return db.get('downloads', trackId);
  },

  async releasePlaylistDownload(id: string, until: number): Promise<DownloadState[]> {
    const { playlist, retained } = await writeAccountLibrary(['playlists', 'downloads'], async tx => {
      const playlists = tx.objectStore('playlists');
      const downloads = tx.objectStore('downloads');
      const playlist = await playlists.get(id);
      const retained: DownloadState[] = [];
      if (playlist) {
        await playlists.put({ ...playlist, keepDownloaded: false });
        for (const trackId of new Set(playlist.trackIds)) {
          const state = await downloads.get(trackId);
          if (state?.status !== 'completed' || state.savedSeparately) continue;
          const updated = { ...state, playlistRetentionUntil: Math.max(state.playlistRetentionUntil ?? 0, until) };
          await downloads.put(updated);
          retained.push(updated);
        }
      }
      return { playlist, retained };
    });
    if (playlist) window.dispatchEvent(new Event('sonora:library-local-changed'));
    return retained;
  },

  async expirePlaylistDownloads(trackIds: string[], now: number): Promise<Map<string, DownloadState | undefined>> {
    return writeAccountLibrary(['playlists', 'downloads', 'audioBlobs'], async tx => {
      const downloads = tx.objectStore('downloads');
      const audio = tx.objectStore('audioBlobs');
      const keptTracks = new Set((await tx.objectStore('playlists').getAll())
        .filter((playlist: Playlist) => playlist.keepDownloaded === true).flatMap((playlist: Playlist) => playlist.trackIds));
      const updates = new Map<string, DownloadState | undefined>();
      for (const trackId of trackIds) {
        const state = await downloads.get(trackId);
        if (state?.status !== 'completed' || state.playlistRetentionUntil === undefined || state.playlistRetentionUntil > now) {
          updates.set(trackId, state);
          continue;
        }
        if (state.savedSeparately || keptTracks.has(trackId)) {
          const updated = { ...state, playlistRetentionUntil: undefined };
          await downloads.put(updated);
          updates.set(trackId, updated);
        } else {
          await downloads.delete(trackId);
          await audio.delete(trackId);
          updates.set(trackId, undefined);
        }
      }
      return updates;
    });
  },

  async getAllDownloads(): Promise<DownloadState[]> {
    const db = await getDB();
    return db.getAll('downloads');
  },

  async getCompletedDownloads(): Promise<DownloadState[]> {
    const db = await getDB();
    const all = await db.getAll('downloads');
    return all.filter((d) => d.status === 'completed');
  },

  async removeDownloadState(trackId: string): Promise<void> {
    await writeAccountLibrary(['downloads'], tx => tx.objectStore('downloads').delete(trackId));
  },

  // Playlists
  async getAllPlaylists(): Promise<Playlist[]> {
    const db = await getDB();
    return db.getAll('playlists');
  },

  async getPlaylist(id: string): Promise<Playlist | undefined> {
    const db = await getDB();
    return db.get('playlists', id);
  },

  async savePlaylist(playlist: Playlist): Promise<void> {
    const previous = await writeAccountLibrary(['playlists'], async tx => {
      const store = tx.objectStore('playlists');
      const previous = await store.get(playlist.id);
      await store.put(playlist);
      return previous;
    });
    window.dispatchEvent(new CustomEvent('sonora:playlist-saved', {detail: {playlist, previous}}));
  },

  async mutatePlaylist(id: string, change: (playlist: Playlist) => Playlist): Promise<Playlist | undefined> {
    const result = await writeAccountLibrary(['playlists'], async tx => {
      const store = tx.objectStore('playlists');
      const current = await store.get(id);
      if (!current) return undefined;
      const updated = change(current);
      await store.put(updated);
      return { current, updated };
    });
    if (!result) return;
    const { current, updated } = result;
    window.dispatchEvent(new CustomEvent('sonora:playlist-saved', {detail: {playlist: updated, previous: current}}));
    return updated;
  },

  async deletePlaylist(id: string): Promise<void> {
    await dbService.removeLibraryItems('playlists', [id]);
  },

  async removeLibraryItems(collection: 'playlists' | 'albums', ids: readonly string[]): Promise<void> {
    if (!ids.length) return;
    await writeAccountLibrary([collection], async tx => {
      await Promise.all(ids.map(id => tx.objectStore(collection).delete(id)));
    });
  },

  // Favorites
  async getFavorites(): Promise<string[]> {
    const db = await getDB();
    const all = await db.getAll('favorites');
    return all.sort((a, b) => a.addedAt - b.addedAt).map(favorite => favorite.trackId);
  },

  async addFavorite(trackId: string): Promise<void> {
    await writeAccountLibrary(['favorites'], tx => tx.objectStore('favorites').put({ trackId, addedAt: Date.now() }));
  },

  async removeFavorite(trackId: string): Promise<void> {
    await writeAccountLibrary(['favorites'], tx => tx.objectStore('favorites').delete(trackId));
  },

  async isFavorite(trackId: string): Promise<boolean> {
    const db = await getDB();
    const fav = await db.get('favorites', trackId);
    return Boolean(fav);
  },

  // History
  async addHistory(trackId: string, track?: Track, play?: { id: string; playedAt: number }): Promise<void> {
    const playedAt = play?.playedAt ?? Date.now();
    const id = play?.id ?? `${playedAt}_${trackId}`;
    const existing = await writeAccountLibrary(['history'], async tx => {
      const store = tx.objectStore('history');
      const existing = play && await store.get(id);
      if (!existing) await store.put({ id, trackId, track, playedAt });
      return existing;
    });
    if (!existing) window.dispatchEvent(new Event('sonora:history-changed'));
  },

  async getRecentHistory(limit = 30): Promise<HistoryItem[]> {
    const db = await getDB();
    const all = await db.getAllFromIndex('history', 'by-playedAt');
    const seen = new Set<string>();
    return all.reverse().filter(item => {
      if (seen.has(item.trackId)) return false;
      seen.add(item.trackId);
      return true;
    }).slice(0, limit);
  },

  async getPlayHistory(limit = 300): Promise<HistoryItem[]> {
    const db = await getDB();
    const all = await db.getAllFromIndex('history', 'by-playedAt');
    return all.reverse().slice(0, limit);
  },

  // Settings
  async getSetting<T>(key: string, defaultValue: T): Promise<T> {
    try {
      const db = await getDB();
      const item = await db.get('settings', key);
      return item ? item.value : defaultValue;
    } catch {
      return defaultValue;
    }
  },

  async setSetting(key: string, value: any): Promise<void> {
    if (key === 'sonora:account:preferences') {
      await writeAccountLibrary(['settings'], tx => tx.objectStore('settings').put({ key, value, updatedAt: Date.now() }));
      return;
    }
    const db = await getDB();
    await db.put('settings', { key, value, updatedAt: Date.now() });
  },

  // Purge all offline downloads
  async clearAllDownloads(): Promise<void> {
    await writeAccountLibrary(['audioBlobs', 'downloads'], async tx => {
      await Promise.all([tx.objectStore('audioBlobs').clear(), tx.objectStore('downloads').clear()]);
    });
  },
};

// Notify account sync after committed metadata writes; audio bytes remain device-local.
for(const method of ['saveTracks','saveAlbums','setArtistFollowing','savePlaylist','mutatePlaylist','removeLibraryItems','addFavorite','removeFavorite','addHistory','setSetting'] as const){
 const original=(dbService as any)[method];
 (dbService as any)[method]=async function(...args:any[]){const result=await original.apply(dbService,args);if(method!=='setSetting'||args[0]==='sonora:account:preferences')window.dispatchEvent(new Event('sonora:library-local-changed'));return result;};
}
