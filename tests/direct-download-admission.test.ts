import { test } from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'node:http';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import app from '../src/server/ytmusic/api.js';
import { directDownloader } from '../src/server/bridge/DirectDownloader.js';
import type { DownloadArtifact } from '../src/server/bridge/DownloadArtifact.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

for (const outcome of ['success', 'error', 'cancel'] as const) test(`shared download admission without requestId recovers after ${outcome}`, async () => {
  const original = directDownloader.download;
  const root = await mkdtemp(resolve('.sonora/admission-test-'));
  const path = join(root, 'audio.webm');
  await writeFile(path, 'fixture');
  const pending: Array<ReturnType<typeof deferred<DownloadArtifact>>> = [];
  const entered = Array.from({ length: 5 }, () => deferred());
  const disposed = deferred(), allowDispose = deferred();

  directDownloader.download = async (_id, signal) => {

    const slot = deferred<DownloadArtifact>();
    const index = pending.push(slot) - 1;
    signal.addEventListener('abort', () => slot.reject(signal.reason), { once: true });
    entered[index]?.resolve();
    return slot.promise;
  };
  const artifact = (blockDispose = false): DownloadArtifact => ({ path, duration: 1, size: 7, dispose: async () => {
    if (blockDispose) { disposed.resolve(); await allowDispose.promise; }
  } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${(server.address() as any).port}/api/ytmusic/download/abcdefghijk`;
  const controller = new AbortController();
  const first = fetch(url, { signal: controller.signal }).then(async response => ({ status: response.status, body: await response.text() }), () => ({ status: 0, body: '' }));
  await entered[0].promise;
  // A progress-bearing request shares the same pool as anonymous downloads.
  const second = fetch(`${url}?session=admission&requestId=12345678-1234-4234-8234-${outcome === 'success' ? '111111111111' : outcome === 'error' ? '222222222222' : '333333333333'}`);
  await entered[1].promise;
  const extra = Array.from({ length: 2 }, () => fetch(url));
  await Promise.all(entered.slice(2, 4).map(item => item.promise));
  const queuedController=new AbortController();
  try {
    const queued=fetch(url,{signal:queuedController.signal});
    await new Promise(resolve=>setTimeout(resolve,40));
    assert.equal(pending.length,4,'a busy download waits instead of failing or starting another provider');
    if (outcome === 'success') {
      pending[0].resolve(artifact(true));
      assert.equal((await first).status, 200);
      await disposed.promise;
      assert.equal(pending.length,4,'retain admission until artifact cleanup finishes');
      allowDispose.resolve();
    } else if (outcome === 'error') {
      pending[0].reject(new Error('fixture download failure'));
      assert.equal((await first).status, 502);
    } else {
      controller.abort();
      await first;
    }
    await Promise.race([entered[4].promise,new Promise((_,reject)=>setTimeout(()=>reject(Error('queued download not admitted')),2000))]);
    pending[4].resolve(artifact());const recovered=await queued;assert.equal(recovered.status,200);await recovered.text();
  } finally {
    queuedController.abort();
    allowDispose.resolve();
    for (const slot of pending) slot.resolve(artifact());
    await first;
    const response = await second; await response.text();
    for (const response of await Promise.all(extra)) await response.text();
    await new Promise<void>(resolve => server.close(() => resolve()));
    directDownloader.download = original;
    await rm(root, { recursive: true, force: true });
  }
});

test('download admission remains occupied during response streaming and releases on disconnect', async () => {
  const original = directDownloader.download;
  const root = await mkdtemp(resolve('.sonora/admission-stream-'));
  const path = join(root, 'audio.webm');
  const file = await open(path, 'w');
  const size = 64 * 1024 * 1024;
  await file.truncate(size); await file.close();
  const disposed = deferred();
  let calls = 0;
  directDownloader.download = async () => {
    calls++;
    return { path, size, duration: 1, dispose: async () => { disposed.resolve(); } };
  };
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${(server.address() as any).port}/api/ytmusic/download/abcdefghijk`;
  const clients: ReturnType<typeof get>[] = [];
  let waitingResponses = 0;
  try {
    for (let index = 0; index < 4; index++) {
      await new Promise<void>((resolve, reject) => {
        const client = get(url, response => { response.pause(); resolve(); });
        client.on('error', reject); clients.push(client);
      });
    }
    const client = get(url, response => { waitingResponses++; response.pause(); });
    client.on('error', () => {}); clients.push(client);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(calls, 4, 'a fifth request queues before starting its provider');
    assert.equal(waitingResponses, 0, 'no fifth transfer may start while four are active');
    clients[0].destroy();
    await disposed.promise;
    for (let attempt = 0; waitingResponses === 0 && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(waitingResponses > 0, 'a waiting transfer starts when a slot is released');
    assert.equal(calls, 5);
    for (const client of clients.slice(1)) client.destroy();
    const recovered = await fetch(url);
    assert.equal(recovered.status, 200);
    await recovered.arrayBuffer();
  } finally {
    for (const client of clients) client.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    directDownloader.download = original;
    await rm(root, { recursive: true, force: true });
  }
});

test('a cleanup failure preserves the completed download status', { timeout: 5000 }, async t => {
  const original = directDownloader.download;
  const root = await mkdtemp(resolve('.sonora/admission-cleanup-'));
  const path = join(root, 'audio.webm');
  const audio = 'fixture audio';
  await writeFile(path, audio);
  const cleanupStarted = deferred(), releaseCleanup = deferred(), cleanupLogged = deferred();
  const warning = t.mock.method(console, 'warn', () => { cleanupLogged.resolve(); });
  let downloads = 0;
  directDownloader.download = async () => {
    const first = ++downloads === 1;
    return {
      path, duration: 1, size: Buffer.byteLength(audio),
      dispose: async () => {
        if (!first) return;
        cleanupStarted.resolve();
        await releaseCleanup.promise;
        throw Object.assign(new Error('Test file could not be removed'), { code: 'EPERM' });
      },
    };
  };
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/ytmusic';
  const request = '12345678-1234-4234-8234-444444444444';
  const query = 'session=cleanup&requestId=' + request;
  const url = base + '/download/abcdefghijk?' + query;
  const progress = async () => (await fetch(base + '/download-status/' + request + '?session=cleanup')).json();

  try {
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), audio);
    await cleanupStarted.promise;
    assert.equal((await progress()).phase, 'completed');
    assert.equal((await progress()).progress, 100);

    releaseCleanup.resolve();
    await cleanupLogged.promise;
    assert.equal(warning.mock.callCount(), 1);
    assert.equal((await progress()).phase, 'completed');

    const subsequent = await fetch(url);
    assert.equal(subsequent.status, 200);
    assert.equal(await subsequent.text(), audio);
  } finally {
    releaseCleanup.resolve();
    directDownloader.download = original;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
