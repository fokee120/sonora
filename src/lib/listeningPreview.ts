import type { Track } from '../types/index.js';
import { youtubeVideoId } from './ytmusic/youtubeMusic.js';

const warmClips = new Map<string, Blob>();
const maxClips = 10;
const maxBytes = 256 * 1024;

export function listeningPreviewUrl(track: Track) {
  const id = youtubeVideoId(track);
  return /^[\w-]{11}$/.test(id) ? '/api/ytmusic/preview/' + id : undefined;
}

export function cachedListeningPreview(url: string) {
  const clip = warmClips.get(url);
  if (clip) {
    warmClips.delete(url);
    warmClips.set(url, clip);
  }
  return clip;
}

export async function warmListeningPreview(url: string, signal: AbortSignal) {
  if (cachedListeningPreview(url)) return;
  try {
    const response = await fetch(url, {
      cache: 'force-cache', signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]), priority: 'low',
    });
    const bytes = Number(response.headers.get('content-length'));
    if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('audio/mpeg')
        || bytes <= 0 || bytes > maxBytes) {
      await response.body?.cancel();
      return;
    }
    const clip = await response.blob();
    if (signal.aborted || clip.size !== bytes) return;
    warmClips.set(url, clip);
    if (warmClips.size > maxClips) warmClips.delete(warmClips.keys().next().value!);
  } catch { /* Warming is optional. The player can request the clip directly. */ }
}
