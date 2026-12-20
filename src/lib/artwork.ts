import { getDB, dbService } from './db.js';
import { LOCAL_ONLY } from './localOnly.js';
import type { Track } from '../types/index.js';

export function highQualityArtwork(url?: string): string {
  if (!url) return '/icon.svg';
  try {
    const parsed = new URL(url);
    if (/^((?:lh\d+|yt3)\.googleusercontent\.com|yt3\.ggpht\.com)$/.test(parsed.hostname)) {
      return url.replace(/=(?:w\d+|s\d+)[^?]*/, '=w1200-h1200-l90-rj');
    }
    if (parsed.hostname === 'i.ytimg.com') return url.replace(/\/(?:hqdefault|mqdefault|default)\.(jpg|webp)/, '/maxresdefault.$1');
  } catch {}
  return url;
}
export function rowThumbnailArtwork(url: string): string {
  try {
    const host = new URL(url).hostname;
    if (/^((?:lh\d+|yt3)\.googleusercontent\.com|yt3\.ggpht\.com)$/.test(host)) {
      return url.replace(/=(?:w\d+|s\d+)[^?]*/, '=w144-h144-l90-rj');
    }
    if (host === 'i.ytimg.com') {
      return url.replace(/\/(?:maxresdefault|sddefault|hqdefault)(\.(?:jpg|webp))(?=$|\?)/, '/mqdefault$1');
    }
  } catch {}
  return url;
}

function artworkFetchUrl(url: string) {
  if (LOCAL_ONLY) return url; // fetched via CapacitorHttp below, no CORS proxy
  const host = new URL(url, location.href).hostname;
  return /^((?:lh\d+|yt3)\.googleusercontent\.com|yt3\.ggpht\.com|i\.ytimg\.com)$/.test(host)
    ? `/api/artwork?url=${encodeURIComponent(url)}` : url;
}

async function fetchArtworkBlob(url: string): Promise<Blob | null> {
  if (LOCAL_ONLY) {
    const { httpRequest } = await import('./innertube/transport.js');
    const result = await httpRequest<Blob>({ url, responseType: 'blob', timeoutMs: 12000 });
    if (result.status < 200 || result.status >= 300) return null;
    const type = result.headers['Content-Type'] || result.headers['content-type'] || '';
    if (!type.startsWith('image/')) return null;
    return result.data.type ? result.data : new Blob([result.data], { type });
  }
  const response = await fetch(artworkFetchUrl(url), { signal: AbortSignal.timeout(12000) });
  if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) return null;
  return response.blob();
}

const pending = new Map<string, { source: string; task: Promise<Blob | null> }>();
let activeArtwork = 0;
const artworkWaiters: Array<() => void> = [];
async function limitedArtwork<T>(work: () => Promise<T>): Promise<T> {
  if (activeArtwork >= 3) await new Promise<void>(resolve => artworkWaiters.push(resolve)); else activeArtwork++;
  try { return await work(); } finally { const next = artworkWaiters.shift(); if (next) next(); else activeArtwork--; }
}
export async function readArtwork(id: string, source?: string): Promise<Blob | null> {
  const record = await (await getDB()).get('artworks', `hq:${id}`);
  if (source !== undefined && record?.sourceUrl !== source) return null;
  return record?.bytes ? new Blob([record.bytes], { type: record.mimeType }) : record?.blob ?? null;
}
export async function forgetArtwork(id: string) {
  pending.delete(id);
  await (await getDB()).delete('artworks', 'hq:' + id);
}
export function cacheArtwork(track: Pick<Track, 'id' | 'artworkUrl'>, original = false): Promise<Blob | null> {
  if (!track.artworkUrl) return Promise.resolve(null);
  const source = original ? track.artworkUrl : highQualityArtwork(track.artworkUrl);
  const previousTask = pending.get(track.id);
  if (previousTask?.source === source) return previousTask.task;
  const load = async () => {
    const db = await getDB();
    const previous = await db.get('artworks', `hq:${track.id}`);
    if ((previous?.bytes?.byteLength || previous?.blob?.size) && previous?.sourceUrl === source) return readArtwork(track.id);
    for (const url of [...new Set([source, track.artworkUrl!])]) {
      try {
        const blob = await fetchArtworkBlob(url);
        if (!blob) continue;
        if (!blob.size || blob.size > 8 * 1024 * 1024) continue;
        // Decode before storing: a 200 response may still be an error image/page.
        const image = new Image(), objectUrl = URL.createObjectURL(blob);
        try { image.src = objectUrl; await image.decode(); if (!image.naturalWidth) continue; }
        finally { URL.revokeObjectURL(objectUrl); }
        // Store in-memory bytes rather than a network-backed Blob/File. Safari
        // can reject those temporary file handles when IndexedDB serializes them.
        const bytes = await blob.arrayBuffer();
        if (pending.get(track.id)?.task !== task) return blob;
        await db.put('artworks', { id: `hq:${track.id}`, bytes, mimeType: blob.type, cachedAt: Date.now(), sourceUrl: url });
        window.dispatchEvent(new CustomEvent('sonora:artwork-saved', { detail: track.id }));
        return blob;
      } catch (error) { console.debug('Artwork cache failed:', error); }
    }
    return readArtwork(track.id, original ? source : undefined);
  };
  const task = limitedArtwork(load).finally(() => {
    if (pending.get(track.id)?.task === task) pending.delete(track.id);
  });
  pending.set(track.id, { source, task });
  return task;
}
export async function repairDownloadedArtwork(tracks: Track[]) {
  const downloads = await dbService.getCompletedDownloads();
  const ids = new Set(downloads.map(item => item.trackId));
  let saved = 0, failed = 0;
  for (const track of tracks.filter(track => ids.has(track.id))) {
    if (await cacheArtwork(track)) saved++; else failed++;
  }
  return { saved, failed };
}
