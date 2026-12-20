import { test, expect } from '@playwright/test';

test.use({viewport:{width:402,height:874}});

const apiFixture = (url: string) => new URL(url).pathname === '/api/account/session'
  ? {profile:{uid:'playback-shell-fixture',displayName:'Listener'},expiresAt:Date.now()+86400000}
  : {status:'ok',enabled:false,unchanged:true,tracks:[],albums:[],artists:[]};

test('development shell does not install a service worker that can reload playback', async ({ page }) => {
  await page.route('**/api/**', route => route.fulfill({ json: apiFixture(route.request().url()) }));
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  const registrations = await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map(registration => registration.scope));
  expect(registrations).toEqual([]);
});

test('opening YouTube search sends no playback requests', async ({ page }) => {
  let prepares = 0;
  let streams = 0;
  await page.route('**/api/**', route => {
    if (route.request().url().includes('/bridge/prepare')) prepares++;
    if (route.request().url().includes('/ytmusic/stream/')) streams++;
    return route.fulfill({ json: apiFixture(route.request().url()) });
  });
  await page.goto('/');
  await page.getByRole('navigation', {name:'Main navigation'}).getByRole('button', {name:'Search',exact:true}).click();
  await expect(page.locator('#search-input')).toBeVisible();
  expect(prepares).toBe(0);
  expect(streams).toBe(0);
});

test('desktop plays an online track and then a completed download with the network off', async ({page, context}) => {
  await page.setViewportSize({width:1280,height:800});
  const {wave} = await import('./fixtures/bridge-media');
  const audio = wave(12);
  const online = {id:'ytm:online01234', title:'Stream fixture', artist:'Test', album:'', duration:12,
    cloudKey:'ytmusic://online01234', source:'ytmusic'};
  const saved = {...online,id:'ytm:download123', title:'Download fixture',cloudKey:'ytmusic://download123'};
  let requests = 0;
  await page.route('**/api/**', route => {
    if (new URL(route.request().url()).pathname.includes('/ytmusic/stream/')) {
      requests++;
      return route.fulfill({contentType:'audio/wav',body:audio});
    }
    return route.fulfill({json:apiFixture(route.request().url())});
  });
  await page.goto('/');
  await expect(page.getByRole('navigation',{name:'Desktop navigation'})).toBeVisible();
  await page.evaluate(async ({saved, bytes}) => {
    const path = '/src/lib/db.ts';
    const {dbService} = await import(path);
    const blob = new Blob([new Uint8Array(bytes)], {type:'audio/wav'});
    await dbService.saveTracks([saved]);
    await dbService.saveAudioBlob(saved.id, blob, blob.type);
    await dbService.saveDownloadState({trackId:saved.id,status:'completed',progress:100,
      bytesDownloaded:blob.size,totalBytes:blob.size,downloadedAt:Date.now()});
  }, {saved,bytes:Array.from(audio)});
  await page.reload();
  await expect(page.getByRole('navigation',{name:'Desktop navigation'})).toBeVisible();
  const play = (track: typeof online) => page.evaluate(async track => {
    const path = '/src/lib/audio/PlayerEngine.ts';
    void (await import(path)).playerEngine.playTrack(track);
  }, track);
  const state = () => page.evaluate(async () => {
    const path = '/src/lib/audio/PlayerEngine.ts';
    const {currentTime, playbackSource, error} = (await import(path)).playerEngine.getState();
    return {currentTime,playbackSource,error};
  });
  await play(online);
  await expect.poll(async () => (await state()).currentTime).toBeGreaterThan(.2);
  expect(await state()).toMatchObject({playbackSource:'cloud',error:null});
  const before = requests;
  // The installed app precaches the metadata parser. Warm the module for Vite's offline test.
  await page.evaluate(async id => {
    const dbPath = '/src/lib/db.ts';
    const audioPath = '/src/lib/offline/audioCompleteness.ts';
    const {dbService} = await import(dbPath);
    const blob = await dbService.getAudioBlob(id);
    await (await import(audioPath)).readAudioDuration(blob);
  }, saved.id);
  await context.setOffline(true);
  await play(saved);
  await expect.poll(async () => {
    const value = await state();
    return {...value, advancing: value.currentTime > .2};
  }).toMatchObject({playbackSource:'local',error:null,advancing:true});
  expect((await state()).error).toBeNull();
  expect(requests).toBe(before);
});
