import { getDB, dbService, assertLibraryWriteOwner } from './db.js';
import { orderedPool } from './importConcurrency.js';
import { fetchImportedPlaylist, importedTrackQuery, parsePlaylistUrl, type ImportedPlaylist, type ImportedTrack } from './playlistImport.js';
import { matchImportedTrack } from './recommendations.js';
import { cachedSearchYoutubeMusic, ytmSongToTrack } from './ytmusic/youtubeMusic.js';
import type { Playlist, Track } from '../types/index.js';

export type ImportJob = {
  playlistId: string;
  playlist: ImportedPlaylist;
  cursor: number;
  missing: number;
  missingEntries?: ImportedTrack[];
  spotifyUpdate?: { requestId?: string; tracks: ImportedTrack[]; added: number };
  status: 'running' | 'done' | 'failed';
  error?: string;
};

const JOBS_KEY = 'playlist_import_jobs';
let busy = false;
let resumeRequested = false;

export const jobsChanged = () => window.dispatchEvent(new Event('sonora:imports-changed'));
const readJobs = () => dbService.getSetting<ImportJob[]>(JOBS_KEY, []);

// A read/write transaction keeps overlapping job updates from overwriting each other.
async function updateJobs(change: (jobs: ImportJob[]) => boolean): Promise<boolean> {
  const db = await getDB();
  const tx = db.transaction('settings', 'readwrite');
  await assertLibraryWriteOwner(tx);
  const jobs: ImportJob[] = (await tx.store.get(JOBS_KEY))?.value ?? [];
  const changed = change(jobs);
  if (changed) await tx.store.put({ key: JOBS_KEY, value: jobs, updatedAt: Date.now() });
  await tx.done;
  if (changed) jobsChanged();
  return changed;
}

export const importJobTracks = (job: ImportJob) => job.spotifyUpdate?.tracks ?? job.playlist.tracks;

function spotifyTrackKey(track: { title: string; artist: string }) {
  const normalize = (text: string) => text.normalize('NFKC').toLowerCase()
    .replace(/['’]/g, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
  const artist = normalize(track.artist || '');
  return normalize(track.title) + '\u0000' + (artist === 'unknown artist' ? '' : artist);
}

function playlistSaved(playlist: Playlist, previous: Playlist) {
  window.dispatchEvent(new CustomEvent('sonora:playlist-saved', { detail: { playlist, previous } }));
  window.dispatchEvent(new Event('sonora:library-local-changed'));
}

export async function startImport(playlistId: string, source: ImportedPlaylist) {
  await queueImport(playlistId, source);
}

export async function updateSpotifyPlaylist(playlistId: string, url?: string) {
  const playlist = await dbService.getPlaylist(playlistId);
  if (!playlist) throw Error('This playlist is no longer in your library.');
  if (playlist.source && playlist.source.type !== 'spotify') throw Error('This playlist has a different source.');
  const source = playlist.source ? { source: 'spotify' as const, id: playlist.source.id } : parsePlaylistUrl(url || '');
  if (source?.source !== 'spotify') throw Error('Paste a Spotify playlist link.');
  const requestId = crypto.getRandomValues(new Uint32Array(2)).join('-');
  await queueImport(playlistId, await fetchImportedPlaylist(source), requestId);
  return requestId;
}

async function queueImport(playlistId: string, source: ImportedPlaylist, requestId?: string) {
  const updatingSpotify = requestId !== undefined;
  const db = await getDB();
  const tx = db.transaction(updatingSpotify ? ['playlists', 'settings', 'tracks'] : ['playlists', 'settings'], 'readwrite');
  await assertLibraryWriteOwner(tx);
  const settings = tx.objectStore('settings');
  const playlists = tx.objectStore('playlists');
  const [setting, previous] = await Promise.all([settings.get(JOBS_KEY), playlists.get(playlistId)]);
  const jobs: ImportJob[] = setting?.value ?? [];
  if (jobs.some(job => job.playlistId === playlistId && job.status === 'running')) {
    await tx.done;
    throw Error('This playlist is already syncing');
  }
  if (!previous) {
    await tx.done;
    throw Error('This playlist is no longer in your library');
  }
  if (updatingSpotify && previous.source && (previous.source.type !== 'spotify' || previous.source.id !== source.sourceId)) {
    await tx.done;
    throw Error('The playlist source changed. Try again.');
  }

  const previousJob = jobs.find(job => job.playlistId === playlistId &&
    job.playlist.source === 'spotify' && job.playlist.sourceId === source.sourceId);
  const missingEntries = updatingSpotify ? previousJob?.missingEntries || [] : [];
  const job: ImportJob = { playlistId, playlist: source, cursor: 0, missing: missingEntries.length, missingEntries, status: 'running' };
  const link: NonNullable<Playlist['source']> = {
    type: source.source, id: source.sourceId, syncedAt: updatingSpotify ? Date.now() : previous.source?.syncedAt,
  };

  if (source.source === 'spotify') {
    const seen = new Set(previous.source?.spotifyTrackKeys);
    for (const entry of previousJob?.playlist.tracks || []) seen.add(spotifyTrackKey(entry));
    if (updatingSpotify) {
      if (previousJob?.status === 'failed') {
        // Retry unfinished entries without revisiting unmatched songs from completed batches.
        for (const entry of importJobTracks(previousJob).slice(previousJob.cursor)) seen.delete(spotifyTrackKey(entry));
        for (const entry of missingEntries) seen.add(spotifyTrackKey(entry));
      }
      const trackStore = tx.objectStore('tracks');
      const savedTracks = await Promise.all(previous.trackIds.map(id => trackStore.get(id)));
      const savedKeys = new Set(savedTracks.flatMap(track => track ? [spotifyTrackKey(track)] : []));
      const pendingKeys = new Set<string>();
      const additions = source.tracks.filter(entry => {
        const key = spotifyTrackKey(entry);
        if (seen.has(key) || pendingKeys.has(key)) return false;
        pendingKeys.add(key);
        if (!savedKeys.has(key)) return true;
        seen.add(key);
        return false;
      });
      job.spotifyUpdate = { requestId, tracks: additions, added: 0 };
      if (!additions.length) job.status = 'done';
    }
    link.spotifyTrackKeys = [...seen];
  }

  const playlist = { ...previous, source: link };
  const next = jobs.filter(item => item.playlistId !== playlistId);
  next.push(job);
  await Promise.all([
    playlists.put(playlist),
    settings.put({ key: JOBS_KEY, value: next, updatedAt: Date.now() }),
    tx.done,
  ]);
  if (updatingSpotify) window.dispatchEvent(new Event('sonora:library-local-changed'));
  else playlistSaved(playlist, previous);
  jobsChanged();
  if (job.status === 'running') void resumeImports();
}

export async function syncPlaylist(id: string) {
  const playlist = await dbService.getPlaylist(id);
  if (!playlist?.source) return;
  if (playlist.source.type === 'spotify') return updateSpotifyPlaylist(id);
  if (playlist.source.type === 'file') {
    const existing = (await readJobs()).find(job => job.playlistId === id);
    if (existing) {
      await startImport(id, existing.playlist);
      return;
    }
  }
  const source = await fetchImportedPlaylist({ source: playlist.source.type, id: playlist.source.id });
  await startImport(id, source);
}

async function appendSpotifyTracks(job: ImportJob, entries: ImportedTrack[], found: Track[]): Promise<number | undefined> {
  const db = await getDB();
  const tx = db.transaction(['playlists', 'tracks', 'settings'], 'readwrite');
  await assertLibraryWriteOwner(tx);
  const playlists = tx.objectStore('playlists');
  const tracks = tx.objectStore('tracks');
  const previous = await playlists.get(job.playlistId);
  if (previous?.source?.type !== 'spotify' || previous.source.id !== job.playlist.sourceId) {
    await tx.done;
    return undefined;
  }

  const saved = found.length ? await Promise.all(previous.trackIds.map(id => tracks.get(id))) : [];
  const ids = new Set(previous.trackIds);
  const keys = new Set(saved.flatMap(track => track ? [spotifyTrackKey(track)] : []));
  const additions = found.filter(track => {
    const key = spotifyTrackKey(track);
    if (ids.has(track.id) || keys.has(key)) return false;
    ids.add(track.id);
    keys.add(key);
    return true;
  });
  for (const track of additions) {
    if (await tracks.getKey(track.id) === undefined) await tracks.add(track);
  }
  const playlist = {
    ...previous,
    source: {
      ...previous.source, spotifyTrackKeys: [...new Set([...(previous.source.spotifyTrackKeys || []), ...entries.map(spotifyTrackKey)])],
    },
    ...(additions.length ? { trackIds: [...previous.trackIds, ...additions.map(track => track.id)], updatedAt: Date.now() } : {}),
  };
  await playlists.put(playlist);
  await tx.done;
  if (additions.length) playlistSaved(playlist, previous);
  else window.dispatchEvent(new Event('sonora:library-local-changed'));
  return additions.length;
}

function checkpoint(job: ImportJob, progress: Pick<ImportJob, 'cursor' | 'status' | 'error'>, missing: ImportedTrack[] = [], added = 0) {
  return updateJobs(jobs => {
    const current = jobs.find(item => item.playlistId === job.playlistId);
    if (current?.status !== 'running' || current.cursor !== job.cursor) return false;
    Object.assign(current, progress);
    if (current.spotifyUpdate) current.spotifyUpdate.added += added;
    current.missingEntries = [...(current.missingEntries || []), ...missing];
    current.missing = current.missingEntries.length;
    return true;
  });
}

async function processImport(job: ImportJob) {
  const entriesToImport = importJobTracks(job);
  try {
    while (navigator.onLine && job.cursor < entriesToImport.length) {
      if (!await dbService.getPlaylist(job.playlistId)) {
        await checkpoint(job, { cursor: job.cursor, status: 'done' });
        return;
      }
      const entries = entriesToImport.slice(job.cursor, job.cursor + 40);
      const results = await orderedPool(entries, 6, async entry => {
        if (entry.videoId && /^[\w-]{11}$/.test(entry.videoId)) {
          return { entry, track: ytmSongToTrack({
            videoId: entry.videoId, title: entry.title, artist: entry.artist, album: entry.album,
            durationSeconds: entry.durationSeconds || 0, thumbnailUrl: entry.artworkUrl,
          }) };
        }
        const candidates = await cachedSearchYoutubeMusic(importedTrackQuery(entry), 'songs');
        return { entry, track: matchImportedTrack(entry, candidates)?.track };
      });
      const found = results.flatMap(result => result.track ? [result.track] : []);
      const missing = results.filter(result => !result.track).map(result => result.entry);
      let saved: boolean;
      let added = 0;
      if (job.spotifyUpdate) {
        const count = await appendSpotifyTracks(job, entries, found);
        saved = count !== undefined;
        added = count ?? 0;
      } else {
        await dbService.saveTracks(found);
        saved = !!await dbService.mutatePlaylist(job.playlistId, latest => ({
          ...latest,
          trackIds: [...new Set([...latest.trackIds, ...found.map(track => track.id)])],
          source: {
            type: job.playlist.source, id: job.playlist.sourceId, syncedAt: Date.now(),
            ...(job.playlist.source === 'spotify' ? {
              spotifyTrackKeys: [...new Set([...(latest.source?.spotifyTrackKeys || []), ...entries.map(spotifyTrackKey)])],
            } : {}),
          },
          updatedAt: Date.now(),
        }));
      }
      const cursor = saved ? job.cursor + entries.length : job.cursor;
      const status = !saved || cursor >= entriesToImport.length ? 'done' : 'running';
      if (!await checkpoint(job, { cursor, status }, saved ? missing : [], added) || status === 'done') return;
      job.cursor = cursor;
    }
    if (job.cursor >= entriesToImport.length) await checkpoint(job, { cursor: job.cursor, status: 'done' });
  } catch (error) {
    await checkpoint(job, {
      cursor: job.cursor, status: 'failed', error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function resumeImports() {
  if (!navigator.onLine) return;
  if (busy) {
    resumeRequested = true;
    return;
  }
  busy = true;
  try {
    do {
      resumeRequested = false;
      for (const job of await readJobs()) {
        if (job.status === 'running' && navigator.onLine) await processImport(job);
      }
    } while (resumeRequested && navigator.onLine);
  } finally {
    busy = false;
  }
}

let missingUpdates: Promise<void> = Promise.resolve();

function queueMissingUpdate(action: () => Promise<void>): Promise<void> {
  const operation = missingUpdates.then(action);
  missingUpdates = operation.catch(() => {});
  return operation;
}

function updateMissing(playlistId: string, change: (entries: ImportedTrack[]) => ImportedTrack[]) {
  return updateJobs(jobs => {
    const job = jobs.find(item => item.playlistId === playlistId);
    if (!job) return false;
    job.missingEntries = change(job.missingEntries || []);
    job.missing = job.missingEntries.length;
    return true;
  });
}

function sameSong(a: ImportedTrack, b: ImportedTrack) {
  return a.title === b.title && a.artist === b.artist;
}

export function manuallyMatchMissing(playlistId: string, entry: ImportedTrack, track: Track, estimated = false): Promise<void> {
  return queueMissingUpdate(async () => {
    await dbService.saveTracks([track]);
    await dbService.mutatePlaylist(playlistId, playlist => {
      const previous = playlist.estimatedMatches?.find(item => sameSong(item, entry) && item.trackId === track.id);
      const estimates = (playlist.estimatedMatches || []).filter(item => !sameSong(item, entry));
      if (estimated) estimates.push({ ...entry, trackId: track.id, added: previous?.added ?? !playlist.trackIds.includes(track.id) });
      return { ...playlist, trackIds: [...new Set([...playlist.trackIds, track.id])], estimatedMatches: estimates, updatedAt: Date.now() };
    });
    await updateMissing(playlistId, entries => entries.filter(item => !sameSong(item, entry)));
  });
}

export function keepEstimatedMatch(playlistId: string, title: string, artist: string): Promise<void> {
  return queueMissingUpdate(async () => {
    await dbService.mutatePlaylist(playlistId, playlist => {
      const match = playlist.estimatedMatches?.find(item => sameSong(item, { title, artist }));
      return { ...playlist, estimatedMatches: (playlist.estimatedMatches || []).filter(item => item !== match)
        .map(item => item.trackId === match?.trackId ? { ...item, added: false } : item), updatedAt: Date.now() };
    });
    jobsChanged();
  });
}

export function undoEstimatedMatch(playlistId: string, title: string, artist: string): Promise<void> {
  return queueMissingUpdate(async () => {
    const playlist = await dbService.getPlaylist(playlistId);
    const match = playlist?.estimatedMatches?.find(item => sameSong(item, { title, artist }));
    if (!playlist || !match) return;
    await dbService.mutatePlaylist(playlistId, latest => {
      const remaining = (latest.estimatedMatches || []).filter(item => !sameSong(item, match));
      const other = remaining.find(item => item.trackId === match.trackId);
      if (match.added && other) other.added = true;
      return { ...latest, trackIds: match.added && !other ? latest.trackIds.filter(id => id !== match.trackId) : latest.trackIds,
        estimatedMatches: remaining, updatedAt: Date.now() };
    });
    const { trackId: _id, added: _added, ...entry } = match;
    if (!await updateMissing(playlistId, entries => entries.some(item => sameSong(item, entry)) ? entries : [...entries, entry])) {
      jobsChanged();
    }
  });
}

export function dismissMissing(playlistId: string, entry: ImportedTrack): Promise<void> {
  return queueMissingUpdate(async () => {
    await updateMissing(playlistId, entries => entries.filter(item => !sameSong(item, entry)));
  });
}

let syncing = false;

export async function autoSyncImports() {
  if (syncing || busy || !navigator.onLine) return;
  syncing = true;
  try {
    const jobs = await readJobs();
    for (const playlist of await dbService.getAllPlaylists()) {
      if (playlist.source && playlist.source.type !== 'spotify' && playlist.source.type !== 'file' &&
          Date.now() - (playlist.source.syncedAt || 0) > 15 * 60000 &&
          !jobs.some(job => job.playlistId === playlist.id && job.status === 'running')) {
        try {
          await syncPlaylist(playlist.id);
        } catch { /* Retry next foreground interval. */ }
      }
    }
  } finally {
    syncing = false;
  }
}

export function finalizeEstimatedMatches(playlistId: string): Promise<void> {
  return queueMissingUpdate(async () => {
    const playlist = await dbService.getPlaylist(playlistId);
    if (!playlist?.estimatedMatches?.length) return;
    const estimates = playlist.estimatedMatches;
    await dbService.mutatePlaylist(playlistId, latest => ({
      ...latest, trackIds: [...new Set([...latest.trackIds, ...estimates.map(match => match.trackId)])],
      estimatedMatches: [], updatedAt: Date.now(),
    }));
    if (!await updateMissing(playlistId, entries => entries.filter(entry => !estimates.some(match => sameSong(match, entry))))) {
      jobsChanged();
    }
  });
}

export async function retryImport(playlistId: string) {
  const retried = await updateJobs(jobs => {
    const job = jobs.find(item => item.playlistId === playlistId);
    if (job?.status !== 'failed') return false;
    job.status = 'running';
    delete job.error;
    return true;
  });
  if (retried) void resumeImports();
}
