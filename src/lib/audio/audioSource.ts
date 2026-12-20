import {getPlaybackDeviceId} from '../sharedPlayback.js';
import {playbackTrace} from './playbackTimings.js';
import type { Track } from '../../types/index.js';
import { isYoutubeTrack, youtubeVideoId } from '../ytmusic/youtubeMusic.js';
import { createUuid } from '../uuid.js';

/**
 * Per-client audio session ID. Each browser gets a unique
 * ID (stored in localStorage) so the server can give concurrent users
 * isolated playback sessions — two people can play different songs at once.
 */
export function getBridgeSessionId(): string {
  const KEY = 'sonora-bridge-session';
  try {
    let id = localStorage.getItem(KEY);
    if (!id) {
      id = 's-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      localStorage.setItem(KEY, id);
    }
    return id;
  } catch {
    return 's-fallback-' + Math.random().toString(36).slice(2);
  }
}

export function bridgeHeaders(): Record<string, string> {
  return { 'X-Session-Id': getBridgeSessionId() };
}

function youtubePlaybackUrl(track: Track, native: boolean, start: number): string {
  const videoId = youtubeVideoId(track);
  if (!/^[\w-]{11}$/.test(videoId)) throw new Error('Invalid YouTube track. Search for it again.');
  // Session ID as query param (<audio src> can't set headers) — isolates
  // this user's playback from other concurrent users on the bridge.
  const path = '/api/ytmusic/stream/' + encodeURIComponent(videoId) + (native ? '/source' : '');
  return `${path}?session=${encodeURIComponent(getBridgeSessionId())}&device=${encodeURIComponent(getPlaybackDeviceId())}${native ? '' : '&format=mp3'}${start > 0 ? `&start=${Math.max(0, start)}` : ''}${playbackTrace()?'&trace='+encodeURIComponent(playbackTrace()):''}`;
}

export function youtubeStreamUrl(track: Track, start = 0): string {
  return youtubePlaybackUrl(track, false, start);
}

export function youtubeNativeStreamUrl(track: Track): string {
  return youtubePlaybackUrl(track, true, 0);
}

export function youtubeDownloadUrl(track: Track): string {
  const sourceId = youtubeVideoId(track);
  // Kissing a Fool: the music video rejects the download while the official
  // Faith remaster is available. Keep downloads attached to the original ID.
  const videoId = sourceId === 'omsBhh8vA7c' ? '2oMBNwv4OW4' : sourceId;
  if (!/^[\w-]{11}$/.test(videoId)) throw new Error('Invalid YouTube track. Search for it again.');
  return `/api/ytmusic/download/${encodeURIComponent(videoId)}?session=${encodeURIComponent(getBridgeSessionId())}`;
}

export async function fetchTrackAudio(track: Track, signal?: AbortSignal, onProgress?: (state: { phase: 'preparing' | 'recording' | 'fetching' | 'finalizing' | 'waiting_transfer'; progress: number; recordedSeconds: number; sourceDuration: number; sourceBytesDownloaded?: number; sourceTotalBytes?: number }) => Promise<void>): Promise<Response> {
  if (track.source === 'podcast') {
    const episode = /^podcast:(\d{1,16})$/.exec(track.id)?.[1];
    const show = track.podcastShowId;
    if (!show || !/^\d{1,16}$/.test(show) || !episode) throw new Error('Open this podcast again to download the episode.');
    const response = await fetch(`/api/podcasts/${show}/episodes/${episode}/download`, { signal, cache: 'no-store' });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(typeof data?.error === 'string' ? data.error : 'This podcast episode could not be downloaded.');
    }
    return response;
  }
  if (isYoutubeTrack(track)) {
    return fetchYoutubeAudio(track, signal, true, onProgress);
  }
  throw new Error('Search for this song again to stream or download it. Saved local audio remains playable.');
}

/** A single full GET avoids unsupported Range requests while the audio backend transcodes MP3. */
export async function fetchYoutubeAudio(track: Track, signal?: AbortSignal, download = false, onProgress?: (state: { phase: 'preparing' | 'recording' | 'fetching' | 'finalizing' | 'waiting_transfer'; progress: number; recordedSeconds: number; sourceDuration: number; sourceBytesDownloaded?: number; sourceTotalBytes?: number }) => Promise<void>): Promise<Response> {
  const metadata = new URLSearchParams({ title: track.title, artist: track.artist, duration: String(track.duration || 0) });
  const polling = new AbortController();
  const requestId = download && onProgress ? createUuid() : undefined;
  if (requestId) metadata.set('requestId', requestId);
  const cancelPolling = () => polling.abort();
  signal?.addEventListener('abort', cancelPolling, { once: true });
  if (signal?.aborted) cancelPolling();
  let response: Response;
  const pending = fetch(`${download ? youtubeDownloadUrl(track) : youtubeStreamUrl(track)}&${metadata}`, {signal,cache:'no-store'});
  const monitor = requestId ? (async () => {
    while (!polling.signal.aborted) {
      try {
        const status = await fetch(`/api/ytmusic/download-status/${requestId}?session=${encodeURIComponent(getBridgeSessionId())}`, { signal: polling.signal, cache: 'no-store' });
        if (status.ok) {
          const state = await status.json();
          if (!polling.signal.aborted && ['preparing', 'recording', 'fetching', 'finalizing', 'waiting_transfer'].includes(state.phase) && Number.isFinite(state.progress)) {
            await onProgress!({
              phase: state.phase,
              progress: Math.min(95, Math.max(0, state.progress)),
              recordedSeconds: Number.isFinite(state.recordedSeconds) ? state.recordedSeconds : 0,
              sourceDuration: Number.isFinite(state.sourceDuration) ? state.sourceDuration : 0,
              sourceBytesDownloaded: Number.isFinite(state.downloadedBytes) ? Math.max(0, state.downloadedBytes) : 0,
              sourceTotalBytes: Number.isFinite(state.totalBytes) ? Math.max(0, state.totalBytes) : 0,
            });
          }
        }
      } catch { /* Status outages must not abort valid downloads. */ }
      if (!polling.signal.aborted) await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); polling.signal.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, 500);
        polling.signal.addEventListener('abort', done, { once: true });
      });
    }
  })() : Promise.resolve();
  try { response = await pending; }
  finally { cancelPolling(); signal?.removeEventListener('abort', cancelPolling); await monitor; }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const detail = data?.details || data?.error;
    throw new Error(typeof detail === 'string' ? detail : 'Sonora audio request failed (HTTP ' + response.status + '). Please retry.');
  }
  const contentType = response.headers.get('content-type') || '';
  if (/text\/|application\/(json|xml)/i.test(contentType)) {
    await response.body?.cancel();
    throw new Error('Sonora audio backend returned a page instead of MP3 audio.');
  }
  return response;
}
