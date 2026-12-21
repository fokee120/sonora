import {ensureSongLyrics} from '../lyrics.js';
import {retryDownload} from './downloadRetry.js';
import { Track, Album, Playlist, DownloadState, StorageQuotaInfo, AudioBlobRecord } from '../../types/index.js';
import { dbService, getDB, writeAccountLibrary } from '../db.js';
import { IAudioStorage } from './IAudioStorage.js';
import { IndexedDBAudioStorage } from './IndexedDBAudioStorage.js';
import { fetchTrackAudio, tryNativeDownload } from '../audio/audioSource.js';
import { LOCAL_ONLY } from '../localOnly.js';
import { Capacitor } from '@capacitor/core';
import { FilesystemAudioStorage } from './FilesystemAudioStorage.js';
import { assertAudioDuration, validateAudioBlob, validatedAudioCopy } from './audioCompleteness.js';
import { cacheArtwork } from '../artwork.js';
import { checkServerConnection, isServerOnline, subscribeConnection } from '../serverConnection.js';
import { playbackPriorityTrack, subscribePlaybackPriority } from '../audio/playbackPriority.js';

const waitingForConnection = Symbol('Download waiting for connection');
const playlistRetentionMs = 24 * 60 * 60 * 1000;
const devicePlaylistKey = (id: string) => 'offline:playlist:' + id;

type Listener = () => void;

export class OfflineManager {
  private static instance: OfflineManager;
  public audioStorage: IAudioStorage;
  private activeControllers = new Map<string, AbortController>();
  private gatePaused = new Set<string>();
  private downloadQueue: Track[] = [];
  private runningDownloads = 0;
  // Local-only downloads are segmented/parallel per track (native 6
  // workers, TS fallback 4); googlevideo paces per IP in aggregate, so
  // fewer tracks at once finishes each song sooner without hammering it.
  private readonly maxConcurrentDownloads = LOCAL_ONLY ? 2 : 20;
  private listeners: Set<Listener> = new Set();
  private downloadsCache = new Map<string, DownloadState>();
  private playlistBatches = new Map<string, { cancelled: boolean }>();
  private albumBatches = new Map<string, { cancelled: boolean }>();
  private notificationTimer: ReturnType<typeof setTimeout> | null = null;
  private accountGeneration = 0;
  private accountTransitioning = false;
  private pendingAccountTransitions = new Set<string>();

  private initialization: Promise<void>;
  private playlistUpdates: Promise<void> = Promise.resolve();
  private retainedAudioCheck: Promise<unknown> = Promise.resolve();
  private retentionWork: Promise<unknown> = Promise.resolve();
  private retentionTimer: ReturnType<typeof setTimeout> | undefined;
  private disabledPlaylists = new Set<string>();
  private constructor() {
    // Local-only native app: downloads are .m4a files in the sandbox.
    // Web/server build (and local-only in a browser) keeps IndexedDB blobs.
    this.audioStorage = LOCAL_ONLY && Capacitor.isNativePlatform()
      ? new FilesystemAudioStorage()
      : new IndexedDBAudioStorage();
    this.initialization = this.init();
    void this.requestPersistentStorageOnce();
    void this.initialization.then(()=>this.saveDownloadedLyrics()).catch(()=>{});
    window.addEventListener('sonora:playlist-saved', event => {
      const detail = (event as CustomEvent<{playlist: Playlist; previous?: Playlist}>).detail;
      this.schedulePlaylist(detail.playlist.id, detail.previous);
    });
    window.addEventListener('sonora:account-transition', event => {
      const detail = (event as CustomEvent<{phase?: string; id?: string}>).detail;
      const phase = detail?.phase;
      const id = detail?.id ?? 'unknown-transition';
      if (phase === 'start') {
        if (this.pendingAccountTransitions.has(id)) return;
        this.pendingAccountTransitions.add(id);
        this.accountGeneration++;
        this.accountTransitioning = true;
        for (const batch of this.playlistBatches.values()) batch.cancelled = true;
        for (const batch of this.albumBatches.values()) batch.cancelled = true;
        for (const controller of this.activeControllers.values()) controller.abort();
        this.activeControllers.clear();
        this.downloadQueue = [];
        this.downloadsCache.clear();
        this.disabledPlaylists.clear();
        this.notify();
      } else if (phase === 'settled' && this.accountTransitioning) {
        this.pendingAccountTransitions.delete(id);
        if (this.pendingAccountTransitions.size) return;
        this.accountTransitioning = false;
        // Rebuild receipts only after cloudAccount has atomically restored the
        // new owner's database. The generation checks in init() prevent an
        // older initialization from repopulating this cache after another switch.
        this.initialization = this.init();
        void this.initialization.then(() => this.reconcileKeptPlaylists()).catch(error => console.warn('Could not restore offline playlists:', error));
      }
    });
    let online = isServerOnline();
    subscribeConnection(() => {
      const next = isServerOnline();
      const reconnected = next && !online;
      online = next;
      if (reconnected) {
        void this.processQueue();
        void this.reconcileKeptPlaylists();
      }
    });
    window.addEventListener('online', () => { void this.saveDownloadedLyrics(); });
    subscribePlaybackPriority(gatedId => {
      if (!gatedId) { void this.processQueue(); return; }
      // A track is starting: pause other songs' downloads (requeued in the
      // abort path below) so the starting track has the bandwidth to itself.
      for (const [id, controller] of this.activeControllers) {
        if (id === gatedId) continue;
        this.gatePaused.add(id);
        controller.abort();
      }
    });
    void this.initialization.then(() => this.reconcileKeptPlaylists()).catch(error => console.warn('Could not restore offline playlists:', error));
    window.addEventListener('pageshow', () => this.scheduleRetentionCleanup());
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) this.scheduleRetentionCleanup();
    });
  }

  private async saveDownloadedLyrics(){
    if(!navigator.onLine)return;
    const states=await dbService.getCompletedDownloads();let cursor=0;
    await Promise.all(Array.from({length:2},async()=>{while(cursor<states.length){const state=states[cursor++];try{const track=await dbService.getTrack(state.trackId);if(track)await ensureSongLyrics(track);}catch{}}}));
  }

  private schedulePlaylist(id: string, previous?: Playlist): void {
    const generation = this.accountGeneration;
    this.playlistUpdates = this.playlistUpdates.then(async () => {
      if (generation !== this.accountGeneration || this.accountTransitioning) return;
      await this.initialization;
      if (generation !== this.accountGeneration || this.accountTransitioning) return;
      const playlist = await dbService.getPlaylist(id);
      if (generation !== this.accountGeneration || this.accountTransitioning) return;
      if (!playlist || playlist.keepDownloaded === false || this.disabledPlaylists.has(id)) return;
      let localIntent = await dbService.getSetting<boolean | null>(devicePlaylistKey(id), null);
      if (generation !== this.accountGeneration || this.accountTransitioning) return;
      const priorIds = previous?.trackIds ?? playlist.trackIds;
      // A synced flag alone cannot authorize a bulk download on this device.
      // Preserve legacy offline playlists when their prior songs are saved locally.
      if (localIntent === null && priorIds.length) {
        const alreadySaved = priorIds.every(trackId => {
          const state = this.downloadsCache.get(trackId);
          return state?.status === 'completed' && state.playlistRetentionUntil === undefined;
        });
        if (alreadySaved) {
          await this.setPlaylistOfflineIntent(id, true);
          if (generation !== this.accountGeneration || this.accountTransitioning) return;
          localIntent = true;
        }
      }
      if (localIntent === false || (!localIntent && playlist.keepDownloaded !== true)) return;
      if (localIntent && !isServerOnline()) return;
      const existingIds = localIntent && previous?.keepDownloaded === true ? new Set(previous.trackIds) : null;
      for (const trackId of playlist.trackIds) {
        if (generation !== this.accountGeneration || this.accountTransitioning) break;
        if (existingIds?.has(trackId) || this.isTrackDownloaded(trackId)) continue;
        if (!localIntent && !await this.audioStorage.has(trackId)) continue;
        if (generation !== this.accountGeneration || this.accountTransitioning) break;
        if (this.disabledPlaylists.has(id)) break;
        const latest = await dbService.getPlaylist(id);
        if (generation !== this.accountGeneration || this.accountTransitioning) break;
        if (!latest || latest.keepDownloaded === false || !latest.trackIds.includes(trackId)) continue;
        const track = await dbService.getTrack(trackId);
        if (track) await this.downloadTrack(track, 'playlist', localIntent === true);
      }
    }).catch(error => console.warn('Could not keep playlist offline:', error));
  }

  private async reconcileKeptPlaylists(): Promise<void> {
    const generation = this.accountGeneration;
    await this.initialization;
    if (generation !== this.accountGeneration || this.accountTransitioning) return;
    const playlists = await dbService.getAllPlaylists();
    if (generation !== this.accountGeneration || this.accountTransitioning) return;
    for (const playlist of playlists) {
      if (generation !== this.accountGeneration || this.accountTransitioning) return;
      this.schedulePlaylist(playlist.id);
    }
  }

  private async setPlaylistOfflineIntent(id: string, keepDownloaded: boolean): Promise<void> {
    await dbService.setSetting(devicePlaylistKey(id), keepDownloaded);
    await dbService.mutatePlaylist(id, playlist => ({...playlist, keepDownloaded}));
    window.dispatchEvent(new Event('sonora:playlist-offline-changed'));
  }

  public getPlaylistDownloadProgress(playlist: Playlist): {fraction:number; completed:number; active:number; total:number} {
    const ids = [...new Set(playlist.trackIds)];
    let completed = 0, active = 0, sum = 0;
    for (const id of ids) {
      const state = this.downloadsCache.get(id);
      if (state?.status === 'completed') { completed++; sum++; }
      else if (state?.status === 'downloading' || state?.status === 'queued') {
        active++;
        if (Number.isFinite(state.progress)) sum += Math.max(0, Math.min(.99, state.progress / 100));
      }
    }
    return {fraction: ids.length ? sum / ids.length : 0, completed, active, total: ids.length};
  }

  public static getInstance(): OfflineManager {
    if (!OfflineManager.instance) {
      OfflineManager.instance = new OfflineManager();
    }
    return OfflineManager.instance;
  }

  private async init(): Promise<void> {
    const generation = this.accountGeneration;
    try {
      const records = await dbService.getAllDownloads();
      for (const record of records) {
        if (generation !== this.accountGeneration || this.accountTransitioning) return;
        if (this.downloadsCache.has(record.trackId)) continue;
        if (record.status === 'queued' || record.status === 'downloading') {
          const track = await dbService.getTrack(record.trackId);
          if (generation !== this.accountGeneration || this.accountTransitioning) return;
          const localOnly = record.savedSeparately === false && record.networkDownloadAllowed !== true;
          if (localOnly && (!track || !await this.audioStorage.has(record.trackId))) {
            await dbService.removeDownloadState(record.trackId);
            continue;
          }
          if (track) {
            const queued: DownloadState = { ...record, status: 'queued', progress: 0, networkDownloadAllowed: !localOnly };
            this.downloadsCache.set(record.trackId, queued);
            this.downloadQueue.push(track);
            await dbService.saveDownloadState(queued);
          }
          else { const failed = { ...record, status: 'failed' as const, error: 'Song information is missing. Search for it again.' }; this.downloadsCache.set(record.trackId, failed); await dbService.saveDownloadState(failed); }
        } else this.downloadsCache.set(record.trackId, record);
      }
      if (generation !== this.accountGeneration || this.accountTransitioning) return;
      this.notify();
      this.scheduleRetentionCleanup();
      void this.processQueue();
    } catch (err) {
      if (generation === this.accountGeneration && !this.accountTransitioning) console.error('Failed to initialize downloads cache:', err);
    }
  }

  private async requestPersistentStorageOnce(): Promise<void> {
    if (!navigator.storage?.persist || !navigator.storage?.persisted) return;
    try {
      const alreadyPersisted = await navigator.storage.persisted();
      if (alreadyPersisted || localStorage.getItem('sonora_storage_persist_requested') === '1') return;
      localStorage.setItem('sonora_storage_persist_requested', '1');
      await navigator.storage.persist();
    } catch (err) {
      console.warn('Failed to request persistent storage:', err);
    }
  }

  public subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    if (this.notificationTimer) return;
    this.notificationTimer = setTimeout(() => { this.notificationTimer = null; for (const listener of this.listeners) listener(); }, 100);
  }

  public createDownloadRestore(backupMagic: string) {
    const generation = this.accountGeneration;
    const assertAccount = () => {
      if (this.accountTransitioning || this.accountGeneration !== generation) throw new Error('Account changed during restore.');
    };
    return async (track: Track, slice: Blob) => {
      await this.initialization;
      assertAccount();
      let damaged: AudioBlobRecord | undefined;
      if (this.isTrackDownloaded(track.id)) {
        const previous = await (await getDB()).get('audioBlobs', track.id);
        if (previous?.blob?.size) {
          // Old WebKit restores could save the whole archive under a song's ID.
          if (previous.blob.size !== previous.size || await previous.blob.slice(0, backupMagic.length).text() === backupMagic) {
            damaged = previous;
          } else return false;
        }
      }
      // WebKit can persist the backing archive of a File slice. Store fresh
      // bytes for this song, using the same read that validates its duration.
      const blob = await validatedAudioCopy(slice, track);
      assertAccount();
      const state: DownloadState = {
        trackId: track.id, status: 'completed', progress: 100, downloadedAt: Date.now(), savedSeparately: true,
        bytesDownloaded: blob.size, totalBytes: blob.size,
      };
      const stored = await writeAccountLibrary(['tracks', 'downloads', 'audioBlobs'], async tx => {
        assertAccount();
        const downloads = tx.objectStore('downloads');
        const audio = tx.objectStore('audioBlobs');
        const existing = await downloads.get(track.id);
        if (existing?.status === 'downloading' || existing?.status === 'queued') return false;
        if (existing?.status === 'completed') {
          const current = await audio.get(track.id);
          if (current?.blob?.size && (!damaged || current.cachedAt !== damaged.cachedAt
            || current.size !== damaged.size || current.blob.size !== damaged.blob.size)) return false;
        }
        const tracks = tx.objectStore('tracks');
        if (!await tracks.count(track.id)) await tracks.put(track);
        await audio.put({ trackId: track.id, blob, mimeType: blob.type, size: blob.size, cachedAt: Date.now() });
        await downloads.put(state);
        return true;
      });
      assertAccount();
      if (stored) {
        this.downloadsCache.set(track.id, state);
        this.notify();
        window.dispatchEvent(new CustomEvent('sonora:download-complete', { detail: track.id }));
        window.dispatchEvent(new Event('sonora:library-local-changed'));
      }
      return stored;
    };
  }

  public whenReady(): Promise<void> {
    return this.initialization;
  }

  public hasPendingDownloads(): boolean {
    return this.activeControllers.size > 0 || this.downloadQueue.length > 0;
  }

  public getDownloadState(trackId: string): DownloadState | undefined {
    return this.downloadsCache.get(trackId);
  }

  public isTrackDownloaded(trackId: string): boolean {
    const state = this.downloadsCache.get(trackId);
    return state?.status === 'completed';
  }

  /** Check legacy files lazily, retaining bytes and all unrelated downloads. */
  public async validateLocalAudio(track: Track, blob: Blob, signal?: AbortSignal, copyForPlayback = false): Promise<Blob> {
    try {
      if (copyForPlayback) return await validatedAudioCopy(blob, track, signal);
      await validateAudioBlob(blob, track, signal);
      return blob;
    } catch (error) {
      signal?.throwIfAborted();
      const existing = this.downloadsCache.get(track.id);
      if (existing?.status === 'completed') {
        const failed: DownloadState = { ...existing, status: 'failed', progress: 0, error: error instanceof Error ? error.message : 'Offline audio could not be verified. Retry the download.' };
        this.downloadsCache.set(track.id, failed);
        await dbService.saveDownloadState(failed);
        this.notify();
      }
      throw error;
    }
  }

  public isTrackDownloading(trackId: string): boolean {
    const state = this.downloadsCache.get(trackId);
    return state?.status === 'downloading' || state?.status === 'queued';
  }

  public getAlbumDownloadStatus(album: Album): 'downloaded' | 'partial' | 'downloading' | 'none' {
    if (!album.tracks || album.tracks.length === 0) return 'none';
    let downloaded = 0;
    let inProgress = 0;

    for (const track of album.tracks) {
      const state = this.downloadsCache.get(track.id);
      if (state?.status === 'completed') {
        downloaded++;
      } else if (state?.status === 'downloading' || state?.status === 'queued') {
        inProgress++;
      }
    }

    if (downloaded === album.tracks.length) return 'downloaded';
    if (inProgress > 0) return 'downloading';
    if (downloaded > 0) return 'partial';
    return 'none';
  }

  public getPlaylistDownloadStatus(playlist: Playlist): 'downloaded' | 'partial' | 'downloading' | 'none' {
    if (!playlist.trackIds || playlist.trackIds.length === 0) return 'none';
    let downloaded = 0;
    let inProgress = 0;

    for (const trackId of playlist.trackIds) {
      const state = this.downloadsCache.get(trackId);
      if (state?.status === 'completed') {
        downloaded++;
      } else if (state?.status === 'downloading' || state?.status === 'queued') {
        inProgress++;
      }
    }

    if (downloaded === playlist.trackIds.length) return 'downloaded';
    if (inProgress > 0) return 'downloading';
    if (downloaded > 0) return 'partial';
    return 'none';
  }

  public getAllDownloadedTrackIds(): Set<string> {
    const set = new Set<string>();
    for (const [trackId, state] of this.downloadsCache.entries()) {
      if (state.status === 'completed') {
        set.add(trackId);
      }
    }
    return set;
  }

  /**
   * Download a single track
   */
  public async downloadTrack(track: Track, source: 'separate' | 'playlist' = 'separate', networkDownloadAllowed = true): Promise<void> {
    const generation = this.accountGeneration;
    await this.initialization;
    if (this.accountTransitioning || generation !== this.accountGeneration) return;
    await this.retentionWork;
    if (this.accountTransitioning || generation !== this.accountGeneration) return;
    const current = this.downloadsCache.get(track.id);
    if (current?.status === 'completed' || current?.status === 'downloading' || current?.status === 'queued') {
      const pinSeparately = source === 'separate' && !current.savedSeparately;
      const allowNetwork = networkDownloadAllowed && current.networkDownloadAllowed === false;
      if (pinSeparately || allowNetwork) {
        const saved = {
          ...current,
          ...(pinSeparately ? { savedSeparately: true, playlistRetentionUntil: undefined } : {}),
          networkDownloadAllowed: networkDownloadAllowed || current.networkDownloadAllowed,
        };
        this.downloadsCache.set(track.id, saved);
        await dbService.saveDownloadState(saved);
      }
      return;
    }

    // Add to queue
    this.downloadQueue.push(track);
    const initialDownloadState: DownloadState = {
      trackId: track.id,
      status: 'queued',
      progress: 0,
      bytesDownloaded: 0,
      totalBytes: track.sizeBytes || 0,
      savedSeparately: source === 'separate',
      networkDownloadAllowed,
    };

    this.downloadsCache.set(track.id, initialDownloadState);
    await dbService.saveDownloadState(initialDownloadState);
    await dbService.saveTracks([track]); // cache track metadata locally
    if (!this.downloadQueue.includes(track)) return;
    this.notify();

    this.processQueue();
  }

  /**
   * Process queued downloads
   */
  private async processQueue(): Promise<void> {
    while (this.downloadQueue.length > 0 && this.runningDownloads < this.maxConcurrentDownloads) {
      const gatedId = playbackPriorityTrack();
      const index = gatedId
        ? this.downloadQueue.findIndex(track => track.id === gatedId)
        : isServerOnline() ? 0 : this.downloadQueue.findIndex(track =>
        this.downloadsCache.get(track.id)?.networkDownloadAllowed === false);
      if (index === -1) break;
      const [track] = this.downloadQueue.splice(index, 1);
      if (!track) break;

      // Double check if cancelled
      const currentState = this.downloadsCache.get(track.id);
      if (!currentState || currentState.status !== 'queued') {
        continue;
      }

      this.runningDownloads++;
      void this.executeTrackDownload(track).catch(error => {if(error?.name!=='AbortError')console.error('Download worker failed:', error);}).finally(() => { this.runningDownloads--; void this.processQueue(); });
    }
  }

  private async retainedAudio(track: Track, signal: AbortSignal): Promise<Blob | null> {
    // An account restore can clear the download receipt while leaving the file
    // intact. Verify one local file at a time before asking the server again.
    const check = this.retainedAudioCheck.then(async () => {
      signal.throwIfAborted();
      const blob = await this.audioStorage.get(track.id);
      if (!blob?.size) return null;
      await validateAudioBlob(blob, track, signal);
      return blob;
    }).catch(() => null);
    this.retainedAudioCheck = check;
    return check;
  }

  private async executeTrackDownload(track: Track): Promise<void> {
    const generation = this.accountGeneration;
    const controller = new AbortController();
    this.activeControllers.set(track.id, controller);

    const updateState = async (updates: Partial<DownloadState>) => {
      controller.signal.throwIfAborted();
      if (generation !== this.accountGeneration || this.accountTransitioning) throw new DOMException('Account changed during download.', 'AbortError');
      const existing = this.downloadsCache.get(track.id) || {
        trackId: track.id,
        status: 'queued' as const,
        progress: 0,
        bytesDownloaded: 0,
        totalBytes: track.sizeBytes || 0,
      };
      const updated: DownloadState = { ...existing, ...updates };
      await dbService.saveDownloadState(updated);
      if (generation !== this.accountGeneration || this.accountTransitioning) throw new DOMException('Account changed during download.', 'AbortError');
      this.downloadsCache.set(track.id, updated);
      this.notify();
    };

    try {
      const retained = await this.retainedAudio(track, controller.signal);
      controller.signal.throwIfAborted();
      if (retained) {
        await updateState({
          status: 'completed', progress: 100, phase: undefined, error: undefined,
          bytesDownloaded: retained.size, totalBytes: retained.size,
          downloadedAt: this.downloadsCache.get(track.id)?.downloadedAt ?? Date.now(),
        });
        return;
      }
      if (this.downloadsCache.get(track.id)?.networkDownloadAllowed === false) {
        await updateState({
          status: 'failed', progress: 0, phase: undefined,
          error: 'Saved audio is incomplete. Download this song to replace it.',
        });
        return;
      }
      await updateState({ status: 'downloading', progress: 0, phase: 'preparing', recordedSeconds: 0, sourceDuration: 0 });
      // Cover failures never discard a successfully downloaded song.
      const lyricsTask=ensureSongLyrics(track).catch(()=>null);
      const artworkTask = track.artworkUrl ? cacheArtwork(track).catch(() => null) : Promise.resolve(null);

      await retryDownload(async()=>{
      controller.signal.throwIfAborted();
      if (!isServerOnline()) throw waitingForConnection;
      await updateState({status:'downloading',phase:'preparing',progress:0,bytesDownloaded:0,totalBytes:track.sizeBytes||0,error:undefined});
      let attemptResponse:Response|undefined,attemptReader:ReadableStreamDefaultReader<Uint8Array>|undefined;
      try{
      if (LOCAL_ONLY && this.audioStorage.prepareDownloadPath) {
        // Stage 3 plugin: URLSession download straight to the sandbox
        // file. Falls through to the ranged TS download when unavailable.
        const mimeType = track.source === 'podcast' ? 'audio/mpeg' : 'audio/mp4';
        const { absolutePath } = await this.audioStorage.prepareDownloadPath(track.id, mimeType);
        controller.signal.throwIfAborted();
        const downloaded = await tryNativeDownload(track, absolutePath, track.id, async progress => {
          if (!controller.signal.aborted) await updateState(progress);
        });
        if (downloaded) {
          controller.signal.throwIfAborted();
          await updateState({ phase: 'validating', progress: 98 });
          const { SonoraAudio, isNativePlayerAvailable } = await import('../nativePlayer.js');
          if (isNativePlayerAvailable()) {
            const { duration } = await SonoraAudio.probe({ path: absolutePath });
            assertAudioDuration(duration, track.duration);
          } else {
            const blob = await this.audioStorage.get(track.id);
            if (!blob) throw new Error('Downloaded audio is missing');
            await validateAudioBlob(blob, track, controller.signal);
          }
          controller.signal.throwIfAborted();
          const size = await this.audioStorage.getFileSize?.(track.id).catch(() => 0) ?? 0;
          await artworkTask;await lyricsTask;
          await updateState({
            status: 'completed', progress: 100,
            bytesDownloaded: size, totalBytes: size,
            downloadedAt: Date.now(),
          });
          return;
        }
      }
      const audioRes = attemptResponse = await fetchTrackAudio(track, controller.signal, async progress => {
        if (!controller.signal.aborted) await updateState(progress);
      });
      controller.signal.throwIfAborted();
      await updateState({ phase: 'transferring' });
      const mimeType = audioRes.headers.get('content-type') || 'application/octet-stream';

      const contentLength = audioRes.headers.get('content-length');
      const totalBytes = contentLength ? parseInt(contentLength, 10) : 0;

      if (!audioRes.body) {
        const blob = await audioRes.blob();
        await updateState({ phase: 'validating', progress: 98 });
        await validateAudioBlob(blob, track, controller.signal, audioRes);
        controller.signal.throwIfAborted();
        await this.audioStorage.save(track.id, blob, blob.type || 'audio/mpeg');
        await artworkTask;await lyricsTask;
        await updateState({
          status: 'completed',
          progress: 100,
          bytesDownloaded: blob.size,
          totalBytes: blob.size,
          downloadedAt: Date.now(),
        });
        return;
      }

      const reader = attemptReader = audioRes.body.getReader();
      let receivedBytes = 0;
      const chunks: Uint8Array[] = [];
      let lastTransferUpdate = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        chunks.push(value);
        receivedBytes += value.length;

        const baseline = this.downloadsCache.get(track.id)?.progress || 0;
        const progress = totalBytes > 0 ? Math.max(baseline, Math.min(98, Math.round((receivedBytes / totalBytes) * 98))) : baseline;
        if (Date.now() - lastTransferUpdate < 250) continue;
        lastTransferUpdate = Date.now();
        await updateState({
          progress,
          bytesDownloaded: receivedBytes,
          totalBytes,
        });
      }

      // Combine into Blob
      if (receivedBytes === 0) throw new Error('The audio provider returned an empty file.');
      const combinedBlob = new Blob(chunks, { type: mimeType });
      controller.signal.throwIfAborted();

      await updateState({ phase: 'validating', progress: 98 });
      await validateAudioBlob(combinedBlob, track, controller.signal, audioRes);
      controller.signal.throwIfAborted();

      // Store only after checking the actual downloaded audio.
      await this.audioStorage.save(track.id, combinedBlob, mimeType);
      await artworkTask;await lyricsTask;

      // Step 4: Finalize metadata
      await updateState({
        status: 'completed',
        progress: 100,
        bytesDownloaded: combinedBlob.size,
        totalBytes: combinedBlob.size,
        downloadedAt: Date.now(),
      });
      }catch (error) {
        if (error instanceof TypeError && !controller.signal.aborted && isServerOnline()) await checkServerConnection();
        if (!isServerOnline()) throw waitingForConnection;
        throw error;
      }finally{if(attemptReader){await attemptReader.cancel().catch(()=>{});attemptReader.releaseLock();}else await attemptResponse?.body?.cancel().catch(()=>{});}
      },controller.signal,async()=>{
        controller.signal.throwIfAborted();
        if (!isServerOnline()) throw waitingForConnection;
        await updateState({status:'downloading',phase:'preparing',progress:0,bytesDownloaded:0,error:undefined});
      });
    } catch (err: any) {
      if (generation !== this.accountGeneration || this.accountTransitioning) {
        // The new owner's download receipts are being restored. Do not let an
        // old worker remove or overwrite those records, even if it settles late.
      } else if (controller.signal.aborted) {
        if (this.gatePaused.delete(track.id) && this.activeControllers.get(track.id)===controller
          && generation === this.accountGeneration && !this.accountTransitioning) {
          // Paused for playback priority, not cancelled: back to queued,
          // partial bytes discarded, resumes when playback starts.
          const queued: DownloadState = { trackId: track.id, status: 'queued', progress: 0, bytesDownloaded: 0,
            totalBytes: track.sizeBytes || 0, recordedSeconds: 0, sourceDuration: 0,
            sourceBytesDownloaded: 0, sourceTotalBytes: 0, error: undefined,
            networkDownloadAllowed: this.downloadsCache.get(track.id)?.networkDownloadAllowed };
          this.downloadsCache.set(track.id, queued);
          await dbService.saveDownloadState(queued);
          if (!this.downloadQueue.some(item => item.id === track.id)) this.downloadQueue.unshift(track);
          this.notify();
        // cancelDownload already removes state; never erase a newer retry.
        } else if(this.activeControllers.get(track.id)===controller){this.downloadsCache.delete(track.id);await dbService.removeDownloadState(track.id);}
      } else if (err === waitingForConnection || !isServerOnline()) {
        await updateState({
          status: 'queued', phase: undefined, progress: 0, bytesDownloaded: 0,
          totalBytes: track.sizeBytes || 0, recordedSeconds: 0, sourceDuration: 0,
          sourceBytesDownloaded: 0, sourceTotalBytes: 0, error: undefined,
        });
        if (!controller.signal.aborted) this.downloadQueue.push(track);
      } else {
        console.error(`Download failed for track ${track.title}:`, err);
        await updateState({
          status: 'failed',
          error: err.message || 'Download failed',
        });
      }
    } finally {
      if(this.activeControllers.get(track.id)===controller)this.activeControllers.delete(track.id);
      this.notify();
    }
  }

  /**
   * Download all tracks in an album
   */
  public async downloadAlbum(album: Album): Promise<void> {
    if (this.accountTransitioning) return;
    if (!album.tracks?.length || this.albumBatches.has(album.id)) return;
    const batch = { cancelled: false };
    this.albumBatches.set(album.id, batch);
    try {
      for (const track of album.tracks) {
        if (batch.cancelled) break;
        await this.downloadTrack(track);
      }
    } finally {
      this.albumBatches.delete(album.id);
    }
  }

  public cancelAlbumDownloads(album: Album): void {
    if (this.accountTransitioning) return;
    const batch = this.albumBatches.get(album.id);
    if (batch) batch.cancelled = true;
    for (const track of album.tracks || []) {
      if (this.isTrackDownloading(track.id)) this.cancelDownload(track.id);
    }
  }

  /**
   * Download all tracks in a playlist
   */
  public async downloadPlaylist(playlist: Playlist, tracks: Track[]): Promise<void> {
    if (this.accountTransitioning) return;
    if (this.playlistBatches.has(playlist.id)) return;
    const batch = { cancelled: false };
    this.playlistBatches.set(playlist.id, batch);
    this.disabledPlaylists.delete(playlist.id);
    try {
      await this.runRetentionWork(() => this.setPlaylistOfflineIntent(playlist.id, true));
      const trackMap = new Map(tracks.map(track => [track.id, track]));
      for (const id of new Set(playlist.trackIds)) {
        if (batch.cancelled || this.disabledPlaylists.has(playlist.id)) break;
        if (this.isTrackDownloaded(id)) continue;
        const track = trackMap.get(id);
        if (track) await this.downloadTrack(track, 'playlist');
      }
    } finally {
      this.playlistBatches.delete(playlist.id);
    }
  }

  public cancelPlaylistDownloads(playlist: Playlist): void {
    if (this.accountTransitioning) return;
    this.disabledPlaylists.add(playlist.id);
    void this.setPlaylistOfflineIntent(playlist.id, false).catch(() => {});
    const batch = this.playlistBatches.get(playlist.id); if (batch) batch.cancelled = true;
    for (const id of playlist.trackIds) if (this.isTrackDownloading(id)) this.cancelDownload(id);
  }

  /**
   * Cancel an active or queued download
   */
  public cancelDownload(trackId: string): void {
    if (this.accountTransitioning) return;
    const generation = this.accountGeneration;
    const controller = this.activeControllers.get(trackId);
    if (controller) {
      controller.abort();
      this.activeControllers.delete(trackId);
    }

    // Remove from in-memory queue
    this.downloadQueue = this.downloadQueue.filter((t) => t.id !== trackId);
    this.downloadsCache.delete(trackId);
    void dbService.removeDownloadState(trackId).catch(error => {
      if (generation === this.accountGeneration && !this.accountTransitioning) console.warn('Could not cancel download:', error);
    });
    this.notify();
  }

  /**
   * Remove a single downloaded track
   */
  public async removeTrackDownload(trackId: string): Promise<void> {
    if (this.accountTransitioning) return;
    const generation = this.accountGeneration;
    this.cancelDownload(trackId);
    await this.audioStorage.delete(trackId);
    if (generation !== this.accountGeneration || this.accountTransitioning) return;
    await dbService.removeDownloadState(trackId);
    this.downloadsCache.delete(trackId);
    this.notify();
  }

  /**
   * Remove entire album download
   */
  public async removeAlbumDownload(album: Album): Promise<void> {
    if (this.accountTransitioning) return;
    if (!album.tracks) return;
    const generation = this.accountGeneration;
    for (const track of album.tracks) {
      if (generation !== this.accountGeneration || this.accountTransitioning) return;
      await this.removeTrackDownload(track.id);
    }
  }

  private runRetentionWork<T>(work: () => Promise<T>): Promise<T> {
    const next = this.retentionWork.then(work);
    this.retentionWork = next.catch(() => {});
    return next;
  }

  private scheduleRetentionCleanup(retryDelay = 0): void {
    clearTimeout(this.retentionTimer);
    let next = Infinity;
    for (const state of this.downloadsCache.values()) {
      if (state.status === 'completed' && state.playlistRetentionUntil !== undefined) {
        next = Math.min(next, state.playlistRetentionUntil);
      }
    }
    if (Number.isFinite(next)) {
      this.retentionTimer = setTimeout(() => {
        void this.expireRetainedDownloads().then(
          () => this.scheduleRetentionCleanup(),
          error => {
            console.warn('Could not clear expired playlist downloads:', error);
            this.scheduleRetentionCleanup(60_000);
          },
        );
      }, Math.max(retryDelay, next - Date.now()));
    }
  }

  private async expireRetainedDownloads(): Promise<void> {
    await this.initialization;
    await this.runRetentionWork(async () => {
      const now = Date.now();
      const expired = [...this.downloadsCache.values()].filter(state =>
        state.status === 'completed' && state.playlistRetentionUntil !== undefined && state.playlistRetentionUntil <= now);
      if (!expired.length) return;
      const updates = await dbService.expirePlaylistDownloads(expired.map(state => state.trackId), now);
      for (const state of expired) {
        if (this.downloadsCache.get(state.trackId) !== state) continue;
        const updated = updates.get(state.trackId);
        if (updated) this.downloadsCache.set(state.trackId, updated);
        else this.downloadsCache.delete(state.trackId);
      }
      this.notify();
    });
  }

  /** Leave the device copy in Downloads after turning off automatic offline saving. */
  public async removePlaylistDownload(playlist: Playlist): Promise<void> {
    if (this.accountTransitioning) return;
    const generation = this.accountGeneration;
    await this.initialization;
    if (generation !== this.accountGeneration || this.accountTransitioning) return;
    await this.runRetentionWork(async () => {
      if (generation !== this.accountGeneration || this.accountTransitioning) return;
      this.disabledPlaylists.add(playlist.id);
      const batch = this.playlistBatches.get(playlist.id);
      if (batch) batch.cancelled = true;
      await dbService.setSetting(devicePlaylistKey(playlist.id), false);
      const retained = await dbService.releasePlaylistDownload(playlist.id, Date.now() + playlistRetentionMs);
      for (const state of retained) this.downloadsCache.set(state.trackId, state);
      window.dispatchEvent(new Event('sonora:playlist-offline-changed'));
      this.scheduleRetentionCleanup();
      this.notify();
    });
  }

  /**
   * Clear all offline downloads and cache
   */
  public async clearAllDownloads(): Promise<void> {
    if (this.accountTransitioning) return;
    const generation = this.accountGeneration;
    const playlists = await dbService.getAllPlaylists();
    if (generation !== this.accountGeneration || this.accountTransitioning) return;
    for (const playlist of playlists) {
      if (generation !== this.accountGeneration || this.accountTransitioning) return;
      this.disabledPlaylists.add(playlist.id);
      if (playlist.keepDownloaded !== false) await this.setPlaylistOfflineIntent(playlist.id, false);
      else await dbService.setSetting(devicePlaylistKey(playlist.id), false);
    }
    for (const batch of this.albumBatches.values()) batch.cancelled = true;
    // Abort any active downloads
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    this.activeControllers.clear();
    this.downloadQueue = [];
    this.downloadsCache.clear();

    await this.audioStorage.clear();
    if (generation !== this.accountGeneration || this.accountTransitioning) return;
    this.scheduleRetentionCleanup();
    this.notify();
  }

  /**
   * Request persistent storage (critical for iOS/Safari PWA)
   */
  public async requestPersistentStorage(): Promise<boolean> {
    if (navigator.storage && navigator.storage.persist) {
      try {
        const isPersisted = await navigator.storage.persist();
        return isPersisted;
      } catch (err) {
        console.warn('Failed to request persistent storage:', err);
        return false;
      }
    }
    return false;
  }

  /**
   * Estimate browser storage usage
   */
  public async getStorageEstimate(): Promise<StorageQuotaInfo> {
    let usage = 0;
    let quota = 0;
    let persisted = false;

    if (navigator.storage && navigator.storage.estimate) {
      try {
        const estimate = await navigator.storage.estimate();
        usage = estimate.usage || 0;
        quota = estimate.quota || 0;
      } catch (err) {
        console.warn('Storage estimate failed:', err);
      }
    }

    if (navigator.storage && navigator.storage.persisted) {
      try {
        persisted = await navigator.storage.persisted();
      } catch {
        persisted = false;
      }
    }

    let downloadCount = 0;
    let downloadSize = 0;

    for (const state of this.downloadsCache.values()) {
      if (state.status === 'completed') {
        downloadCount++;
        downloadSize += state.bytesDownloaded || 0;
      }
    }

    return {
      usage,
      quota,
      usageMB: Number((usage / (1024 * 1024)).toFixed(1)),
      quotaMB: Number((quota / (1024 * 1024)).toFixed(1)),
      percentUsed: quota > 0 ? Number(((usage / quota) * 100).toFixed(1)) : 0,
      persisted,
      trackCount: downloadCount,
      downloadSizeMB: Number((downloadSize / (1024 * 1024)).toFixed(1)),
    };
  }
}

export const offlineManager = OfflineManager.getInstance();
