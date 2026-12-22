import {getPlaybackDeviceId} from '../sharedPlayback.js';
import {playbackTrace} from './playbackTimings.js';
import type { Track } from '../../types/index.js';
import { isYoutubeTrack, youtubeVideoId } from '../ytmusic/youtubeMusic.js';
import { createUuid } from '../uuid.js';
import { LOCAL_ONLY } from '../localOnly.js';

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

/** Download id swap (see youtubeDownloadUrl) shared by local downloads. */
export function downloadVideoId(track: Track): string {
  const sourceId = youtubeVideoId(track);
  const videoId = sourceId === 'omsBhh8vA7c' ? '2oMBNwv4OW4' : sourceId;
  if (!/^[\w-]{11}$/.test(videoId)) throw new Error('Invalid YouTube track. Search for it again.');
  return videoId;
}

/**
 * Playable stream URL for a YouTube track. Local-only resolves the
 * googlevideo m4a URL on-device (VISIONOS resolver); web keeps the
 * server stream route.
 */
export async function resolveTrackStreamUrl(track: Track, signal?: AbortSignal): Promise<string> {
  if (!LOCAL_ONLY) return youtubeNativeStreamUrl(track);
  const { resolveStreamUrl } = await import('../innertube/resolver.js');
  return resolveStreamUrl(youtubeVideoId(track), { signal });
}

/**
 * Full resolved stream (URL + contentLength + mimeType) for the native
 * player: the bounded-range resource loader needs the exact byte length
 * and container type up front. Local-only; null on web, where playback
 * goes through the server stream route instead.
 */
export async function resolveTrackStream(track: Track, signal?: AbortSignal) {
  if (!LOCAL_ONLY) return null;
  const { resolveStream } = await import('../innertube/resolver.js');
  return resolveStream(youtubeVideoId(track), { signal });
}

type DownloadProgress = { phase: 'preparing' | 'recording' | 'fetching' | 'finalizing' | 'waiting_transfer'; progress: number; recordedSeconds: number; sourceDuration: number; sourceBytesDownloaded?: number; sourceTotalBytes?: number };

/**
 * Ranged download of a resolved m4a. googlevideo paces a non-ranged GET
 * to ~0.03 MiB/s and ranged chunks to ~0.5 MiB/s sequential (measured
 * 2026-12-21), so chunks are fetched by parallel workers. On 403/410 the URL is
 * re-resolved once (shared across workers) and unfinished chunks retry
 * against the fresh URL at their offsets (same itag 140 representation).
 * Unknown total length falls back to sequential chunks.
 */
const DOWNLOAD_CHUNK_BYTES = 1024 * 1024;
const DOWNLOAD_WORKERS = 4;

async function fetchResolvedAudio(videoId: string, signal?: AbortSignal, onProgress?: (state: DownloadProgress) => Promise<void>): Promise<Response> {
  const { resolveStream, handleStreamForbidden } = await import('../innertube/resolver.js');
  const { httpRequest } = await import('../innertube/transport.js');
  let resolved = await resolveStream(videoId, { signal });
  const total = resolved.contentLength || 0;
  if (!total) return fetchResolvedAudioSequential(videoId, resolved, signal, onProgress);

  const buffer = new Uint8Array(total);
  let url = resolved.url;
  let generation = 0;
  let reResolved = false;
  let reResolvePromise: Promise<void> | null = null;
  let nextStart = 0;
  let received = 0;
  let wholeFile = false;
  let failure: Error | null = null;
  let progressChain: Promise<void> = Promise.resolve();

  const reportProgress = () => {
    if (!onProgress) return;
    const snapshot = received;
    progressChain = progressChain.then(() => onProgress({
      phase: 'fetching',
      progress: Math.min(95, Math.round((snapshot / total) * 95)),
      recordedSeconds: 0,
      sourceDuration: resolved.durationSeconds || 0,
      sourceBytesDownloaded: snapshot,
      sourceTotalBytes: total,
    })).catch(() => {});
  };

  const reResolve = (): Promise<void> => {
    reResolvePromise ??= (async () => {
      const fresh = await handleStreamForbidden(videoId, signal);
      if (fresh.contentLength && fresh.contentLength !== total) {
        throw new Error('YouTube returned a different audio file. Please retry.');
      }
      resolved = fresh;
      url = fresh.url;
      generation++;
    })();
    return reResolvePromise;
  };

  const fetchChunk = async (start: number, expected: number): Promise<void> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      signal?.throwIfAborted();
      if (wholeFile) return;
      const chunkGeneration = generation;
      const result = await httpRequest<ArrayBuffer>({
        url,
        responseType: 'arraybuffer',
        timeoutMs: 120_000,
        signal,
        headers: { Range: `bytes=${start}-${start + expected - 1}` },
      });
      if (result.status === 403 || result.status === 410) {
        if (generation !== chunkGeneration) continue; // another worker refreshed the URL
        if (reResolvePromise) { await reResolvePromise; continue; }
        if (reResolved) throw new Error('YouTube refused the audio download. Try again.');
        reResolved = true;
        await reResolve();
        continue;
      }
      if (result.status !== 206 && result.status !== 200) {
        throw new Error('Audio download failed (HTTP ' + result.status + '). Please retry.');
      }
      const bytes = new Uint8Array(result.data);
      if (result.status === 200 && bytes.length === total) {
        // Range ignored: whole body in hand, other workers can stop.
        buffer.set(bytes, 0);
        wholeFile = true;
        received = total;
        reportProgress();
        return;
      }
      if (bytes.length !== expected) continue; // short read: retry the chunk
      if (wholeFile) return;
      buffer.set(bytes, start);
      received += bytes.length;
      reportProgress();
      return;
    }
    throw new Error('Audio download failed. Please retry.');
  };

  const worker = async (): Promise<void> => {
    try {
      for (;;) {
        if (failure || wholeFile) return;
        signal?.throwIfAborted();
        const start = nextStart;
        nextStart += DOWNLOAD_CHUNK_BYTES;
        if (start >= total) return;
        await fetchChunk(start, Math.min(DOWNLOAD_CHUNK_BYTES, total - start));
      }
    } catch (error) {
      failure ??= error instanceof Error ? error : new Error(String(error));
    }
  };

  await Promise.all(Array.from({ length: DOWNLOAD_WORKERS }, () => worker()));
  await progressChain;
  signal?.throwIfAborted();
  if (failure) throw failure;
  if (received < total) throw new Error('The audio provider returned an incomplete file.');
  const blob = new Blob([buffer as BlobPart], { type: resolved.mimeType || 'audio/mp4' });
  return new Response(blob, {
    headers: { 'Content-Type': blob.type, 'Content-Length': String(blob.size) },
  });
}

/** Sequential ranged download for streams with unknown total length. */
async function fetchResolvedAudioSequential(
  videoId: string,
  initial: Awaited<ReturnType<typeof import('../innertube/resolver.js').resolveStream>>,
  signal?: AbortSignal,
  onProgress?: (state: DownloadProgress) => Promise<void>,
): Promise<Response> {
  const { handleStreamForbidden } = await import('../innertube/resolver.js');
  const { httpRequest } = await import('../innertube/transport.js');
  let resolved = initial;
  let url = resolved.url;
  let total = 0;
  let received = 0;
  let reResolved = false;
  const chunks: Uint8Array[] = [];
  while (!total || received < total) {
    signal?.throwIfAborted();
    const end = total ? Math.min(received + DOWNLOAD_CHUNK_BYTES, total) - 1 : received + DOWNLOAD_CHUNK_BYTES - 1;
    const result = await httpRequest<ArrayBuffer>({
      url,
      responseType: 'arraybuffer',
      timeoutMs: 120_000,
      signal,
      headers: { Range: `bytes=${received}-${end}` },
    });
    if (result.status === 403 || result.status === 410) {
      if (reResolved) throw new Error('YouTube refused the audio download. Try again.');
      reResolved = true;
      resolved = await handleStreamForbidden(videoId, signal);
      url = resolved.url;
      continue;
    }
    if (result.status !== 206 && result.status !== 200) {
      throw new Error('Audio download failed (HTTP ' + result.status + '). Please retry.');
    }
    const bytes = new Uint8Array(result.data);
    if (!bytes.length) break;
    if (result.status === 200 && received > 0) {
      // Range ignored mid-download: restart from this full body.
      chunks.length = 0;
      received = 0;
    }
    chunks.push(bytes);
    received += bytes.length;
    const range = result.headers['Content-Range'] || result.headers['content-range'];
    const rangeTotal = range ? Number(range.split('/')[1]) : NaN;
    if (Number.isFinite(rangeTotal) && rangeTotal > 0) total = rangeTotal;
    if (result.status === 200) total = received;
    if (onProgress) {
      await onProgress({
        phase: 'fetching',
        progress: total ? Math.min(95, Math.round((received / total) * 95)) : 0,
        recordedSeconds: 0,
        sourceDuration: resolved.durationSeconds || 0,
        sourceBytesDownloaded: received,
        sourceTotalBytes: total,
      });
    }
    if (bytes.length < DOWNLOAD_CHUNK_BYTES && !total) break;
  }
  if (!received) throw new Error('The audio provider returned an empty file.');
  const blob = new Blob(chunks as BlobPart[], { type: resolved.mimeType || 'audio/mp4' });
  return new Response(blob, {
    headers: { 'Content-Type': blob.type, 'Content-Length': String(blob.size) },
  });
}

/**
 * Native URLSession download (SonoraAudio plugin) straight to a sandbox
 * path. Returns false when the plugin is unavailable so callers fall back
 * to the ranged TS download above.
 *
 * Passing the resolver's contentLength opts into the plugin's segmented
 * parallel download (googlevideo paces a single connection); podcasts
 * have no known length and keep the single background-session task.
 *
 * Plugin contract: `download()` resolves when the task starts, not when
 * the file lands — completion/failure arrive as downloadComplete /
 * downloadError events, so this awaits those (matched by id) before
 * reporting success. Progress events carry bytesWritten and a 0-1
 * fraction (-1 when the total is unknown). A 403/410 (expired/IP-bound
 * URL) re-resolves once and retries, mirroring fetchResolvedAudio;
 * without that, the caller's retry would reuse the cached dead URL.
 */
export async function tryNativeDownload(
  track: Track, path: string, id: string,
  onProgress?: (state: DownloadProgress) => Promise<void>,
): Promise<boolean> {
  if (!LOCAL_ONLY) return false;
  const { SonoraAudio, isNativePlayerAvailable } = await import('../nativePlayer.js');
  if (!isNativePlayerAvailable()) return false;
  const isPodcast = track.source === 'podcast' && !!track.mediaUrl;
  let url: string;
  let contentLength: number | undefined;
  let duration = track.duration || 0;
  if (isPodcast) {
    url = track.mediaUrl!;
  } else {
    const { resolveStream } = await import('../innertube/resolver.js');
    const resolved = await resolveStream(downloadVideoId(track));
    url = resolved.url;
    contentLength = resolved.contentLength || undefined;
    duration = resolved.durationSeconds || duration;
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await runNativeDownload(SonoraAudio, { url, path, id, contentLength }, duration, onProgress);
      return true;
    } catch (error) {
      const forbidden = (error as { needsReresolve?: boolean }).needsReresolve === true;
      if (isPodcast || attempt > 0 || !forbidden) throw error;
      const { handleStreamForbidden } = await import('../innertube/resolver.js');
      const fresh = await handleStreamForbidden(downloadVideoId(track));
      url = fresh.url;
      contentLength = fresh.contentLength || undefined;
    }
  }
}

type NativeDownloadPlugin = typeof import('../nativePlayer.js').SonoraAudio;

async function runNativeDownload(
  SonoraAudio: NativeDownloadPlugin,
  options: { url: string; path: string; id: string; contentLength?: number },
  duration: number,
  onProgress?: (state: DownloadProgress) => Promise<void>,
): Promise<void> {
  const handles: Array<{ remove: () => Promise<void> }> = [];
  try {
    await new Promise<void>((resolve, reject) => {
      void (async () => {
        handles.push(await SonoraAudio.addListener('downloadComplete', (event) => {
          if (event.id === options.id) resolve();
        }));
        handles.push(await SonoraAudio.addListener('downloadError', (event) => {
          if (event.id !== options.id) return;
          const error = new Error(event.message || 'Native download failed') as Error & {
            needsReresolve?: boolean; httpStatus?: number;
          };
          error.needsReresolve = event.needsReresolve;
          error.httpStatus = event.httpStatus;
          reject(error);
        }));
        if (onProgress) {
          handles.push(await SonoraAudio.addListener('downloadProgress', (event) => {
            if (event.id !== options.id) return;
            const fraction = event.progress >= 0
              ? event.progress
              : (event.totalBytes > 0 ? event.bytesWritten / event.totalBytes : 0);
            void onProgress({
              phase: 'fetching',
              progress: Math.min(95, Math.max(0, fraction * 100)),
              recordedSeconds: 0, sourceDuration: duration,
              sourceBytesDownloaded: event.bytesWritten, sourceTotalBytes: event.totalBytes,
            });
          }));
        }
        await SonoraAudio.download(options);
      })().catch(reject);
    });
  } finally {
    for (const handle of handles) await handle.remove().catch(() => {});
  }
}

export async function fetchTrackAudio(track: Track, signal?: AbortSignal, onProgress?: (state: { phase: 'preparing' | 'recording' | 'fetching' | 'finalizing' | 'waiting_transfer'; progress: number; recordedSeconds: number; sourceDuration: number; sourceBytesDownloaded?: number; sourceTotalBytes?: number }) => Promise<void>): Promise<Response> {
  if (LOCAL_ONLY) {
    if (track.source === 'podcast') {
      if (!track.mediaUrl || !/^https:\/\//i.test(track.mediaUrl)) {
        throw new Error('Open this podcast again to download the episode.');
      }
      const { httpRequest } = await import('../innertube/transport.js');
      const result = await httpRequest<Blob>({ url: track.mediaUrl, responseType: 'blob', timeoutMs: 900_000, signal });
      if (result.status < 200 || result.status >= 300 || !result.data?.size) {
        throw new Error('This podcast episode could not be downloaded.');
      }
      return new Response(result.data, {
        headers: { 'Content-Type': result.data.type || 'audio/mpeg', 'Content-Length': String(result.data.size) },
      });
    }
    if (isYoutubeTrack(track)) return fetchResolvedAudio(downloadVideoId(track), signal, onProgress);
    throw new Error('Search for this song again to stream or download it. Saved local audio remains playable.');
  }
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
