const backupPath = /^\/offline-backup\/v1\/([0-9a-f-]{36})\/Sonora-downloads\.sonora-backup$/i;
const backupKey = 'sonora:download-backup:';
const backupLifetime = 60 * 60 * 1000;
const chunkSize = 256 * 1024;

function readRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function* backupChunks(db, plan) {
  for (let start = 0; start < plan.header.length; start += chunkSize) {
    yield plan.header.subarray(start, start + chunkSize);
  }
  for (const {id, bytes} of plan.entries) {
    const tx = db.transaction(['settings', 'downloads', 'audioBlobs'], 'readonly');
    const [owner, receipt, audio] = await Promise.all([
      readRequest(tx.objectStore('settings').get('cloud:owner')),
      readRequest(tx.objectStore('downloads').get(id)),
      readRequest(tx.objectStore('audioBlobs').get(id)),
    ]);
    if ((owner?.value ?? null) !== plan.owner || receipt?.status !== 'completed' || audio?.blob?.size !== bytes) {
      throw new Error('Downloads changed while saving the backup.');
    }
    for (let start = 0; start < bytes; start += chunkSize) {
      yield new Uint8Array(await audio.blob.slice(start, start + chunkSize).arrayBuffer());
    }
  }
}

async function downloadResponse(token, head) {
  const open = indexedDB.open('personal-music-player-db');
  open.onupgradeneeded = () => open.transaction.abort();
  const db = await readRequest(open);
  try {
    const settings = db.transaction('settings', 'readonly').objectStore('settings');
    const [saved, owner] = await Promise.all([
      readRequest(settings.get(backupKey + token)),
      readRequest(settings.get('cloud:owner')),
    ]);
    const plan = saved?.value;
    if (!plan || Date.now() - saved.updatedAt >= backupLifetime || plan.owner !== (owner?.value ?? null)) {
      db.close();
      return {response: new Response(null, {status: 404})};
    }
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="Sonora-downloads.sonora-backup"',
      'Content-Length': String(plan.size),
      'Cache-Control': 'no-store',
      'X-Sonora-Local-Backup': '1',
    };
    if (head) {
      db.close();
      return {response: new Response(null, {headers})};
    }
    const chunks = backupChunks(db, plan);
    let complete;
    const finished = new Promise(resolve => { complete = resolve; });
    const finish = () => { db.close(); complete(); };
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const chunk = await chunks.next();
          if (!chunk.done) controller.enqueue(chunk.value);
          else { controller.close(); finish(); }
        } catch (error) { controller.error(error); finish(); }
      },
      async cancel() {
        try { await chunks.return(); }
        finally { finish(); }
      },
    });
    return {response: new Response(body, {headers}), finished};
  } catch (error) {
    db.close();
    throw error;
  }
}

self.addEventListener('fetch', event => {
  const {request} = event;
  const url = new URL(request.url);
  const match = backupPath.exec(url.pathname);
  if (url.origin !== self.location.origin || !match || !['GET', 'HEAD'].includes(request.method)) return;
  if (request.headers.get('Sec-Fetch-Site') === 'cross-site') {
    event.respondWith(new Response(null, {status: 404}));
    return;
  }
  const download = downloadResponse(match[1], request.method === 'HEAD');
  event.respondWith(download.then(({response}) => response, () => new Response(null, {status: 404})));
  // Safari's download manager needs the worker alive until it consumes the body.
  const agent = self.navigator.userAgent;
  if (agent.includes('AppleWebKit') && !agent.includes('Chrome')) {
    event.waitUntil(download.then(({finished}) => finished, () => {}));
  }
});
