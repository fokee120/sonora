// Range access to existing downloads, without a second copy in Cache Storage.
self.addEventListener('message', event => {
  if (event.data === 'sonora:offline-audio-v1') event.ports[0]?.postMessage(true);
});

self.addEventListener('fetch', event => {
  const {request} = event;
  const url = new URL(request.url);
  const match = /^\/offline-audio\/v1\/(ytm%3A[\w-]{11})$/i.exec(url.pathname);
  if (url.origin !== self.location.origin || !match || !['GET', 'HEAD'].includes(request.method)) return;
  event.respondWith((async () => {
    if (request.mode === 'navigate' || request.headers.get('Sec-Fetch-Site') === 'cross-site') {
      return new Response(null, {status:404});
    }
    try {
      const id = decodeURIComponent(match[1]);
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open('personal-music-player-db');
        open.onupgradeneeded = () => open.transaction.abort();
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      let receipt, record;
      try {
        const tx = db.transaction(['downloads','audioBlobs'], 'readonly');
        const read = name => new Promise((resolve,reject) => {
          const entry = tx.objectStore(name).get(id);
          entry.onsuccess = () => resolve(entry.result);
          entry.onerror = () => reject(entry.error);
        });
        [receipt, record] = await Promise.all([read('downloads'), read('audioBlobs')]);
      } finally { db.close(); }
      const blob = record?.blob;
      if (receipt?.status !== 'completed' || !blob?.size) return new Response(null, {status:404});
      const headers = new Headers({
        'Accept-Ranges':'bytes', 'Content-Type':blob.type || record.mimeType || 'audio/mpeg', 'Cache-Control':'no-store',
      });
      const range = request.headers.get('Range');
      if (!range) {
        headers.set('Content-Length', String(blob.size));
        return new Response(request.method === 'HEAD' ? null : blob, {headers});
      }
      const bounds = /^bytes=(\d*)-(\d*)$/.exec(range);
      const start = bounds?.[1] ? Number(bounds[1]) : Math.max(0, blob.size - Number(bounds?.[2]));
      const end = bounds?.[1] && bounds[2] ? Math.min(Number(bounds[2]), blob.size - 1) : blob.size - 1;
      if (!bounds || (!bounds[1] && !bounds[2]) || !Number.isSafeInteger(start) || start > end) {
        headers.set('Content-Range', 'bytes */' + blob.size);
        return new Response(null, {status:416, headers});
      }
      headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + blob.size);
      headers.set('Content-Length', String(end - start + 1));
      return new Response(request.method === 'HEAD' ? null : blob.slice(start, end + 1), {status:206, headers});
    } catch { return new Response(null, {status:404}); }
  })());
});
