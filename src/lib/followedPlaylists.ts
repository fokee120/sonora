import { accountSnapshot } from './cloudAccount.js';
import { getDB } from './db.js';
import { profilePlaylistResource } from './profileCache.js';
import { isServerOnline, subscribeConnection } from './serverConnection.js';
import type { FollowedPlaylistSource, Playlist, Track } from '../types/index.js';

export type PublishedPlaylist = { id: string; title: string; description?: string; artworkUrl?: string; tracks: Track[] };
export type PublishedPlaylistResult = { name: string; playlists: PublishedPlaylist[] };

type Source = Pick<FollowedPlaylistSource, 'profileId' | 'playlistId'>;
type Snapshot = { ownerName: string; playlist: PublishedPlaylist } | null;
const sameSource = (playlist: Playlist | undefined, source: Source) =>
  playlist?.savedFrom?.profileId === source.profileId && playlist.savedFrom.playlistId === source.playlistId;

export function followedPlaylistOwner(playlist: Playlist) {
  if (!playlist.savedFrom) return undefined;
  return playlist.savedFrom.ownerName || playlist.description?.match(/^Saved from (.+)$/)?.[1] || 'Playlist owner';
}

export async function storeFollowedPlaylist(viewer: string, source: Source, snapshot: Snapshot, checkedAt: number, localId?: string) {
  const db = await getDB();
  const tx = db.transaction(['settings', 'playlists', 'tracks'], 'readwrite');
  const playlists = tx.objectStore('playlists');
  const owner = await tx.objectStore('settings').get('cloud:owner');
  if (owner?.value !== viewer) { await tx.done; return; }
  const previous = localId ? await playlists.get(localId) : (await playlists.getAll()).find(item => sameSource(item, source));
  if ((localId && !sameSource(previous, source)) || (!snapshot && !previous) || (previous?.savedFrom?.snapshotAt ?? 0) > checkedAt) {
    await tx.done;
    return previous;
  }

  const remote = snapshot?.playlist;
  const snapshotTracks = remote?.tracks ?? [];
  const trackIds = [...new Set(snapshotTracks.map(track => track.id))];
  const ownerName = snapshot?.ownerName || (previous && followedPlaylistOwner(previous));
  const next: Playlist = {
    ...previous,
    id: previous?.id ?? 'pl_' + crypto.randomUUID(),
    title: remote?.title ?? previous!.title,
    description: remote ? remote.description || '' : undefined,
    artworkUrl: remote?.artworkUrl,
    trackIds,
    createdAt: previous?.createdAt ?? checkedAt,
    updatedAt: checkedAt,
    savedFrom: { ...source, ownerName, snapshotAt: checkedAt, ...(snapshot ? {} : { unavailable: true }) },
  };
  const changed = !previous || previous.title !== next.title || previous.description !== next.description
    || previous.artworkUrl !== next.artworkUrl || previous.savedFrom?.ownerName !== ownerName
    || !!previous.savedFrom?.unavailable !== !snapshot || JSON.stringify(previous.trackIds) !== JSON.stringify(trackIds);
  const writtenTracks: Track[] = [];
  const catalog = tx.objectStore('tracks');
  for (const track of snapshotTracks) {
    const existing = await catalog.get(track.id);
    // Undefined remote fields must not clobber local values: that made the
    // merge differ on every refresh, retriggering sync in a loop.
    const merged = { ...existing, ...Object.fromEntries(Object.entries(track).filter(([, v]) => v !== undefined)) };
    if (JSON.stringify(existing) !== JSON.stringify(merged)) {
      await catalog.put(merged);
      writtenTracks.push(merged);
    }
  }
  if (changed) await playlists.put(next);
  await tx.done;
  if (changed) window.dispatchEvent(new CustomEvent('sonora:playlist-saved', { detail: { playlist: next, previous } }));
  if (changed || writtenTracks.length) {
    window.dispatchEvent(new CustomEvent('sonora:followed-playlist-changed', { detail: { playlist: changed ? next : undefined, tracks: writtenTracks } }));
    window.dispatchEvent(new Event('sonora:library-local-changed'));
  }
  return changed ? next : previous;
}

const pending = new Map<string, Promise<void>>();

export function refreshFollowedPlaylist(playlist: Playlist) {
  const account = accountSnapshot();
  const viewer = account.profile?.uid;
  const source = playlist.savedFrom;
  if (!viewer || viewer==='guest' || !account.authenticated || !source || !isServerOnline()) return;
  const key = viewer + ':' + playlist.id;
  const existing = pending.get(key);
  if (existing) return existing;

  const checkedAt = Date.now();
  const request = (async () => {
    const response = await fetch('/api/account/' + profilePlaylistResource(source.profileId, source.playlistId), {
      cache: 'no-store', signal: AbortSignal.timeout(8_000),
    });
    if (accountSnapshot().profile?.uid !== viewer || !accountSnapshot().authenticated) return;
    if (response.status === 404) {
      await storeFollowedPlaylist(viewer, source, null, checkedAt, playlist.id);
    } else if (response.ok) {
      const result: PublishedPlaylistResult = await response.json();
      const remote = result.playlists?.find(item => item.id === source.playlistId);
      if (remote && Array.isArray(remote.tracks) && accountSnapshot().profile?.uid === viewer && accountSnapshot().authenticated) {
        await storeFollowedPlaylist(viewer, source, { ownerName: result.name, playlist: remote }, checkedAt, playlist.id);
      }
    }
  })().catch(() => {
    // Keep the last available snapshot when the session or connection is temporarily unavailable.
  }).finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}

export function watchFollowedPlaylists() {
  // Disconnected local-only: refresh() no-ops (guest is not a real account
  // owner for followed snapshots) and local snapshots stay playable.
  let running = false;
  let active = true;
  const refresh = async () => {
    if (running || document.hidden || !isServerOnline() || !accountSnapshot().authenticated) return;
    running = true;
    try {
      const playlists = (await (await getDB()).getAll('playlists')).filter(playlist => playlist.savedFrom);
      for (let index = 0; active && index < playlists.length; index += 3) {
        await Promise.all(playlists.slice(index, index + 3).map(refreshFollowedPlaylist));
      }
    } finally { running = false; }
  };
  const schedule = () => { void refresh().catch(() => {}); };
  schedule();
  const timer = window.setInterval(schedule, 30_000);
  window.addEventListener('focus', schedule);
  document.addEventListener('visibilitychange', schedule);
  let connected = isServerOnline();
  let viewer = accountSnapshot().authenticated ? accountSnapshot().profile?.uid : undefined;
  const stopConnection = subscribeConnection(() => {
    const next = isServerOnline();
    if (next && !connected) schedule();
    connected = next;
  });
  const accountChanged = () => {
    const account = accountSnapshot();
    const next = account.authenticated ? account.profile?.uid : undefined;
    if (next && next !== viewer) schedule();
    viewer = next;
  };
  window.addEventListener('sonora:account-access', accountChanged);
  window.addEventListener('sonora:cloud-library-changed', schedule);
  return () => {
    active = false;
    clearInterval(timer);
    window.removeEventListener('focus', schedule);
    document.removeEventListener('visibilitychange', schedule);
    stopConnection();
    window.removeEventListener('sonora:account-access', accountChanged);
    window.removeEventListener('sonora:cloud-library-changed', schedule);
  };
}
