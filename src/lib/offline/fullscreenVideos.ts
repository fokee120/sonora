export const fullscreenVideoCache = 'sonora-fullscreen-videos-v1';
const maxClipBytes = 3 * 1024 * 1024;
const videoPath = (id: string) => '/offline-video/' + id + '.mp4';

export async function getSavedFullscreenVideo(id: string) {
  if (!('caches' in window)) return;
  try {
    const response = await caches.match(videoPath(id), { cacheName: fullscreenVideoCache });
    if (response) return { path: videoPath(id), blob: await response.blob() };
  } catch {}
}

export async function saveFullscreenVideo(id: string, source: string, signal: AbortSignal) {
  if (!('caches' in window) || !/^\/api\/visual\/[\w-]{11}\/clip(?:\?ticket=[\w-]{32})?$/.test(source)) return;
  const response = await fetch(source, { signal, priority: 'low', cache: 'no-store' });
  const bytes = Number(response.headers.get('Content-Length'));
  if (response.status !== 200 || !(bytes > 0 && bytes <= maxClipBytes)
    || response.headers.get('Content-Type')?.split(';')[0] !== 'video/mp4') {
    await response.body?.cancel();
    return;
  }
  const blob = await response.blob();
  if (blob.size !== bytes || signal.aborted) return;
  const path = videoPath(id);
  const cache = await caches.open(fullscreenVideoCache);
  signal.throwIfAborted();
  await cache.put(path, new Response(blob, { headers: {
    'Content-Type': 'video/mp4', 'Content-Length': String(bytes), 'Accept-Ranges': 'bytes',
  } }));
  return { path, blob };
}
