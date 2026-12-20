import {test,expect,type Page} from '@playwright/test';
test.use({serviceWorkers:'block'});
const prefixHeaders = { 'X-Audio-Asset': 'fixture', 'X-Audio-Prefix-Bytes': '320', 'X-Audio-Expires': String(Date.now()+3600000) };
const track={id:'ytm:abcdefghijk',source:'ytmusic',sourceId:'abcdefghijk',title:'A complete song',artist:'Artist',album:'Album',duration:1};
function wav(){const size=16000,b=Buffer.alloc(size+44);b.write('RIFF');b.writeUInt32LE(size+36,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(8000,24);b.writeUInt32LE(16000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(size,40);return b;}
test.beforeEach(async({page})=>{await page.addInitScript(()=>Object.defineProperty(navigator.serviceWorker,'controller',{value:{}}));await page.route('**/api/**',r=>r.fulfill({json:r.request().url().includes('/account/session')?{profile:{uid:'fixture'},expiresAt:Date.now()+86400000}:r.request().url().includes('/account/library')?{unchanged:true}:{status:'ok',tracks:[],songs:[],artists:[],albums:[]}}));await page.goto('/');await page.evaluate(async()=>{const c='/src/lib/offline/AudioCache.ts';await(await import(c)).audioCache.setLimit(0);});});
test('complete downloads are reused without network requests or automatic-cache bytes',async({page})=>{
 let requests=0;await page.route('**/api/ytmusic/prefix/**',r=>{requests++;return r.abort();});
 const result=await page.evaluate(async({track,bytes})=>{const d='/src/lib/db.ts',c='/src/lib/offline/AudioCache.ts';const {dbService}=await import(d);const blob=new Blob([new Uint8Array(bytes)],{type:'audio/wav'});await dbService.saveAudioBlob(track.id,blob,'audio/wav');await dbService.saveDownloadState({trackId:track.id,status:'completed',progress:100,bytesDownloaded:blob.size,totalBytes:blob.size});const cache=(await import(c)).audioCache;const reused=await dbService.getAudioBlob(track.id);await cache.setLimit(.25);cache.enqueue([track]);await new Promise(r=>setTimeout(r,150));return{size:reused.size,stats:await cache.stats()};},{track,bytes:[...wav()]});
 expect(requests).toBe(0);expect(result.size).toBe(wav().length);expect(result.stats.count).toBe(0);expect(result.stats.failed).toBe(0);
});
test('offline songs stay out of the pending queue while an online prefix is in flight', async ({ page }) => {
 let release!: () => void;
 const gate = new Promise<void>(resolve => { release = resolve; });
 const prefixIds: string[] = [];
 await page.route('**/api/ytmusic/prefix/**', async route => {
  const id = new URL(route.request().url()).pathname.split('/').at(-1)!;
  prefixIds.push(id);
  if (id === 'openstream1') await gate;
  await route.fulfill({ status: 204, headers: prefixHeaders });
 });
 const pending = () => page.evaluate(async () => {
  const path = '/src/lib/offline/AudioCache.ts';
  return (await import(path)).audioCache.stats();
 });
 await page.evaluate(async seed => {
  const d = '/src/lib/db.ts', c = '/src/lib/offline/AudioCache.ts';
  const { getDB } = await import(d);
  const { audioCache } = await import(c);
  const fixture = Array.from({ length: 2000 }, (_, index) => {
   const sourceId = 'audit' + String(index).padStart(6, '0');
   return { ...seed, id: 'ytm:' + sourceId, sourceId, cloudKey: 'ytmusic://' + sourceId };
  });
  const blocker = { ...seed, id: 'ytm:openstream1', sourceId: 'openstream1', cloudKey: 'ytmusic://openstream1' };
  const missing = { ...seed, id: 'ytm:missingdata', sourceId: 'missingdata', cloudKey: 'ytmusic://missingdata' };
  const tx = (await getDB()).transaction(['downloads', 'audioBlobs'], 'readwrite');
  const downloads = tx.objectStore('downloads');
  const audio = tx.objectStore('audioBlobs');
  const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/mpeg' });
  await Promise.all(fixture.flatMap(song => [
   downloads.put({ trackId: song.id, status: 'completed', progress: 100, bytesDownloaded: blob.size, totalBytes: blob.size }),
   audio.put({ trackId: song.id, blob, mimeType: blob.type, size: blob.size, cachedAt: Date.now() }),
  ]));
  await downloads.put({ trackId: missing.id, status: 'completed', progress: 100, bytesDownloaded: 3, totalBytes: 3 });
  await tx.done;
  (window as any).offlineCacheFixture = { fixture, missing };
  await audioCache.setLimit(.25);
  audioCache.enqueue([blocker]);
 }, track);
 try {
  await expect.poll(() => prefixIds).toEqual(['openstream1']);
  await page.evaluate(async () => {
   const path = '/src/lib/offline/AudioCache.ts';
   const { audioCache } = await import(path);
   const { fixture, missing } = (window as any).offlineCacheFixture;
   audioCache.enqueue([...fixture, missing]);
   audioCache.enqueueSearch([fixture[50]], new AbortController().signal);
   audioCache.setNext(fixture[100]);
  });
  expect(await pending()).toMatchObject({ working: 1, queued: 1 });
  expect(prefixIds).toEqual(['openstream1']);
 } finally { release(); }
 await expect.poll(() => prefixIds).toEqual(['openstream1', 'missingdata']);
 await expect.poll(async () => (await pending()).queued).toBe(0);
});

test('legacy duplicate cache entries are removed on startup while the downloaded file stays intact',async({page})=>{
 await page.evaluate(async({track,bytes})=>{const d='/src/lib/db.ts';const {dbService,getDB}=await import(d),db=await getDB(),blob=new Blob([new Uint8Array(bytes)],{type:'audio/wav'});await dbService.saveAudioBlob(track.id,blob,'audio/wav');await dbService.saveDownloadState({trackId:track.id,status:'completed',progress:100,bytesDownloaded:blob.size,totalBytes:blob.size});await db.put('autoAudio',{trackId:track.id,bytes:await blob.arrayBuffer(),mimeType:blob.type,size:blob.size,cachedAt:Date.now(),lastPlayedAt:0});},{track,bytes:[...wav()]});await page.reload();
 const result=await page.evaluate(async id=>{const d='/src/lib/db.ts',c='/src/lib/offline/AudioCache.ts';const cache=(await import(c)).audioCache;const stats=await cache.stats();return{count:stats.count,download:await(await import(d)).dbService.hasAudioBlob(id)};},track.id);expect(result).toEqual({count:0,download:true});
});
test('a new download removes its old automatic cache copy and an uncached song can still be cached',async({page})=>{
 await page.route('**/api/ytmusic/prefix/**',r=>r.fulfill({status:204,headers:prefixHeaders}));
 await page.evaluate(async track=>{const c='/src/lib/offline/AudioCache.ts';const cache=(await import(c)).audioCache;await cache.setLimit(.25);cache.enqueue([track]);},track);
 await expect.poll(()=>page.evaluate(async()=>{const c='/src/lib/offline/AudioCache.ts';return(await(await import(c)).audioCache.stats()).count;})).toBe(1);
 await page.evaluate(async({track,bytes})=>{const d='/src/lib/db.ts',db=(await import(d)).dbService,blob=new Blob([new Uint8Array(bytes)],{type:'audio/wav'});await db.saveAudioBlob(track.id,blob,'audio/wav');await db.saveDownloadState({trackId:track.id,status:'completed',progress:100,bytesDownloaded:blob.size,totalBytes:blob.size});},{track,bytes:[...wav()]});
 await expect.poll(()=>page.evaluate(async()=>{const c='/src/lib/offline/AudioCache.ts';return(await(await import(c)).audioCache.stats()).count;})).toBe(0);
});

test('an in-flight automatic fetch cannot recreate a cache copy after its download completes',async({page})=>{
 let release!:()=>void,started!:()=>void;const gate=new Promise<void>(r=>release=r),requestStarted=new Promise<void>(r=>started=r);
 await page.route('**/api/ytmusic/prefix/**',async r=>{started();await gate;await r.fulfill({status:204,headers:prefixHeaders});});
 await page.evaluate(async track=>{const c='/src/lib/offline/AudioCache.ts',cache=(await import(c)).audioCache;await cache.setLimit(.25);cache.enqueue([track]);},track);
 await requestStarted;
 await page.evaluate(async({track,bytes})=>{const d='/src/lib/db.ts',db=(await import(d)).dbService,blob=new Blob([new Uint8Array(bytes)],{type:'audio/wav'});await db.saveAudioBlob(track.id,blob,'audio/wav');await db.saveDownloadState({trackId:track.id,status:'completed',progress:100,bytesDownloaded:blob.size,totalBytes:blob.size});},{track,bytes:[...wav()]});
 release();
 await expect.poll(()=>page.evaluate(async()=>{const c='/src/lib/offline/AudioCache.ts',cache=(await import(c)).audioCache;await(cache as any).writes;const stats=await cache.stats();return {count:stats.count,working:stats.working};})).toEqual({count:0,working:0});
});


test('a prefix that cannot fit beside the playing song leaves existing receipts intact', async ({ page }) => {
 const current = { ...track, id: 'ytm:cachepin001', sourceId: 'cachepin001', title: 'Playing song' };
 const older = { ...track, id: 'ytm:cacheold001', sourceId: 'cacheold001', title: 'Earlier cached song' };
 const oversized = { ...track, id: 'ytm:cachebig001', sourceId: 'cachebig001', title: 'Large prefix' };
 const smaller = { ...track, id: 'ytm:cachesml001', sourceId: 'cachesml001', title: 'Small prefix' };
 const sizes = { [current.sourceId]: 600, [older.sourceId]: 100, [oversized.sourceId]: 250, [smaller.sourceId]: 150 };
 await page.route('**/api/ytmusic/prefix/**', route => {
  const videoId = new URL(route.request().url()).pathname.split('/').at(-1)!;
  return route.fulfill({ status: 204, headers: { ...prefixHeaders,
   'X-Audio-Asset': videoId, 'X-Audio-Prefix-Bytes': String(sizes[videoId]) } });
 });
 await page.evaluate(async () => {
  const path = '/src/lib/offline/AudioCache.ts';
  await (await import(path)).audioCache.setLimit(800 / 1024 ** 3);
 });
 const enqueue = (candidate: typeof track) => page.evaluate(async candidate => {
  const path = '/src/lib/offline/AudioCache.ts';
  (await import(path)).audioCache.enqueue([candidate]);
 }, candidate);
 const receipts = () => page.evaluate(async () => {
  const path = '/src/lib/db.ts';
  return (await (await import(path)).getDB()).getAllKeys('autoAudio');
 });
 const stats = () => page.evaluate(async () => {
  const path = '/src/lib/offline/AudioCache.ts';
  return (await import(path)).audioCache.stats();
 });
 await enqueue(current);
 await expect.poll(receipts).toEqual([current.id]);
 await enqueue(older);
 await expect.poll(receipts).toEqual([older.id, current.id]);
 await page.evaluate(async current => {
  const path = '/src/lib/offline/AudioCache.ts';
  await (await import(path)).audioCache.played(current);
 }, current);

 await enqueue(oversized);
 await expect.poll(async () => (await stats()).failed).toBe(1);
 expect(await receipts()).toEqual([older.id, current.id]);

 await enqueue(smaller);
 await expect.poll(receipts).toEqual([current.id, smaller.id]);
 await expect.poll(async () => (await stats()).bytes).toBe(750);
});


test('disabling the automatic cache cancels active work and allows a fresh request after re-enabling', async ({ page }) => {
 let releaseFirst!: () => void;
 const firstReceipt = new Promise<void>(resolve => { releaseFirst = resolve; });
 const calls: string[] = [];
 await page.route('**/api/ytmusic/prefix/**', async route => {
  calls.push(new URL(route.request().url()).pathname.split('/').at(-1)!);
  if (calls.length === 1) await firstReceipt;
  await route.fulfill({ status: 204, headers: prefixHeaders }).catch(() => {});
 });
 await page.evaluate(() => {
  document.documentElement.dataset.abortedPrefixes = '0';
  const fetchAudio = window.fetch.bind(window);
  window.fetch = (input, options) => {
   if (String(input).includes('/api/ytmusic/prefix/')) {
    options?.signal?.addEventListener('abort', () => {
     const root = document.documentElement;
     root.dataset.abortedPrefixes = String(Number(root.dataset.abortedPrefixes) + 1);
    }, { once: true });
   }
   return fetchAudio(input, options);
  };
 });

 const setLimit = (limit: number) => page.evaluate(async limit => {
  const path = '/src/lib/offline/AudioCache.ts';
  await (await import(path)).audioCache.setLimit(limit);
 }, limit);
 const enqueue = (candidate: typeof track) => page.evaluate(async candidate => {
  const path = '/src/lib/offline/AudioCache.ts';
  const cache = (await import(path)).audioCache;
  cache.enqueue([candidate]);
  return cache.stats();
 }, candidate);
 const stats = () => page.evaluate(async () => {
  const path = '/src/lib/offline/AudioCache.ts';
  return (await import(path)).audioCache.stats();
 });

 await setLimit(.25);
 await enqueue(track);
 try {
  await expect.poll(() => calls).toEqual([track.sourceId]);
  await setLimit(0);
  await expect(page.locator('html')).toHaveAttribute('data-aborted-prefixes', '1');
  const disabled = await enqueue({ ...track, id: 'ytm:disabled001', sourceId: 'disabled001' });
  expect(disabled).toMatchObject({ gb: 0, queued: 0, count: 0 });
  await expect.poll(async () => (await stats()).working).toBe(0);

  await setLimit(.25);
  await enqueue(track);
  await expect.poll(() => calls).toEqual([track.sourceId, track.sourceId]);
  await expect.poll(async () => (await stats()).count).toBe(1);
 } finally {
  releaseFirst();
 }
});


test('the automatic cache limit propagates to another open tab and stops its pending request', async ({ page, context }) => {
 const setLimit = (tab: Page, gb: number) => tab.evaluate(async value => {
  const path = '/src/lib/offline/AudioCache.ts';
  await (await import(path)).audioCache.setLimit(value);
 }, gb);
 const stats = (tab: Page) => tab.evaluate(async () => {
  const path = '/src/lib/offline/AudioCache.ts';
  return (await import(path)).audioCache.stats();
 });
 await setLimit(page, .25);
 const otherTab = await context.newPage();
 let release!: () => void;
 const heldResponse = new Promise<void>(resolve => { release = resolve; });
 let requests = 0;
 try {
  await otherTab.route('**/api/**', route => {
   const path = new URL(route.request().url()).pathname;
   if (path === '/api/account/session') return route.fulfill({ json: { profile: { uid: 'fixture' }, expiresAt: Date.now() + 86400000 } });
   return route.fulfill({ json: { status: 'ok', unchanged: true, songs: [], tracks: [] } });
  });
  await otherTab.route('**/api/ytmusic/prefix/**', async route => {
   requests++;
   if (requests === 1) await heldResponse;
   await route.fulfill({ status: 204, headers: prefixHeaders }).catch(() => {});
  });
  await otherTab.goto('/');
  expect((await stats(otherTab)).gb).toBe(.25);
  await otherTab.getByRole('button', { name: 'Settings', exact: true }).first().click();
  await otherTab.getByRole('navigation', { name: 'Settings pages' }).getByRole('button', { name: 'General' }).click();
  const limitInput = otherTab.getByRole('spinbutton', { name: 'Cache limit in GB' });
  await expect(limitInput).toHaveValue('0.25');
  const enqueue = () => otherTab.evaluate(async track => {
   const path = '/src/lib/offline/AudioCache.ts';
   (await import(path)).audioCache.enqueue([track]);
  }, track);
  await enqueue();
  await expect.poll(() => requests).toBe(1);

  await setLimit(page, 0);
  await expect.poll(() => stats(otherTab)).toMatchObject({ gb: 0, working: 0, queued: 0, count: 0 });
  await expect(limitInput).toHaveValue('0');
  release();
  await enqueue();
  expect((await stats(otherTab)).queued).toBe(0);
  expect(requests).toBe(1);

  await limitInput.fill('0.75');
  await setLimit(page, .5);
  await expect.poll(async () => (await stats(otherTab)).gb).toBe(.5);
  await expect(limitInput).toHaveValue('0.75');
  await enqueue();
  await expect.poll(() => requests).toBe(2);
  await expect.poll(async () => (await stats(otherTab)).count).toBe(1);
 } finally {
  release();
  await otherTab.close();
 }
});


test('a response cannot save a receipt if the durable setting changed before the tab was notified', async ({ page }) => {
 let start!: () => void;
 let release!: () => void;
 const requested = new Promise<void>(resolve => { start = resolve; });
 const heldResponse = new Promise<void>(resolve => { release = resolve; });
 await page.route('**/api/ytmusic/prefix/**', async route => {
  start();
  await heldResponse;
  await route.fulfill({ status: 204, headers: prefixHeaders }).catch(() => {});
 });
 try {
  await page.evaluate(async candidate => {
   const path = '/src/lib/offline/AudioCache.ts';
   const cache = (await import(path)).audioCache;
   await cache.setLimit(.25);
   cache.enqueue([candidate]);
  }, track);
  await requested;
  await page.evaluate(async () => {
   const path = '/src/lib/db.ts';
   // Simulate a peer's committed setting before the inter-tab notification arrives.
   await (await import(path)).dbService.setSetting('audio_cache_gb', 0);
  });
 } finally { release(); }
 await expect.poll(() => page.evaluate(async () => {
  const path = '/src/lib/offline/AudioCache.ts';
  return (await import(path)).audioCache.stats();
 })).toMatchObject({ working: 0, count: 0, gb: .25 });
 expect(await page.evaluate(async id => {
  const path = '/src/lib/db.ts';
  return (await (await import(path)).getDB()).getKey('autoAudio', id);
 }, track.id)).toBeUndefined();
});

for (const receiveNotification of [true, false]) {
 test('manual clear prevents another tab restoring a prefix ' + (receiveNotification ? 'with' : 'without') + ' notification', async ({ page, context }) => {
  const stats = (tab: Page) => tab.evaluate(async () => {
   const file = '/src/lib/offline/AudioCache.ts';
   return (await import(file)).audioCache.stats();
  });
  await page.evaluate(async () => {
   const file = '/src/lib/offline/AudioCache.ts';
   await (await import(file)).audioCache.setLimit(.25);
  });
  const peer = await context.newPage();
  const pending = { ...track, id: 'ytm:cacheold001', sourceId: 'cacheold001' };
  let release!: () => void;
  const response = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  try {
   if (!receiveNotification) await peer.addInitScript(() => Object.defineProperty(window, 'BroadcastChannel', { value: undefined }));
   await peer.route('**/api/**', route => route.fulfill({ json: route.request().url().includes('/account/session')
    ? { profile: { uid: 'fixture' }, expiresAt: Date.now() + 86400000 }
    : { status: 'ok', unchanged: true, tracks: [], songs: [] } }));
   await peer.route('**/api/ytmusic/prefix/**', async route => {
    const id = route.request().url().split('/').pop()!;
    calls.push(id);
    if (id === pending.sourceId) await response;
    await route.fulfill({ status: 204, headers: prefixHeaders }).catch(() => {});
   });
   await peer.goto('/');
   const enqueue = (candidate: typeof track) => peer.evaluate(async item => {
    const file = '/src/lib/offline/AudioCache.ts';
    (await import(file)).audioCache.enqueue([item]);
   }, candidate);
   await enqueue(track);
   await expect.poll(async () => (await stats(peer)).count).toBe(1);
   await enqueue(pending);
   await expect.poll(() => calls).toEqual([track.sourceId, pending.sourceId]);
   await page.evaluate(async () => {
    const file = '/src/lib/offline/AudioCache.ts';
    await (await import(file)).audioCache.clear();
   });
   if (receiveNotification) {
    await expect.poll(() => stats(peer)).toMatchObject({ count: 0, working: 0, gb: .25 });
   }
   release();
   await expect.poll(async () => (await stats(peer)).working).toBe(0);
   const records = () => peer.evaluate(async () => {
    const file = '/src/lib/db.ts';
    const { getDB, dbService } = await import(file);
    return { keys: await (await getDB()).getAllKeys('autoAudio'), metadata: await dbService.getSetting('auto_audio_prefix_metadata_v3', []) };
   });
   expect(await records()).toEqual({ keys: [], metadata: [] });
   if (!receiveNotification) {
    await peer.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect.poll(async () => (await stats(peer)).count).toBe(0);
   }
   await enqueue(track);
   await expect.poll(async () => (await stats(peer)).count).toBe(1);
   expect((await records()).keys).toEqual([track.id]);
  } finally {
   release();
   await peer.close();
  }
 });
}
