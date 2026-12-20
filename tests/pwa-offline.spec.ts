import { test, expect } from '@playwright/test';
import { createServer, request } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { open, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { wave } from './fixtures/bridge-media';

test('production app reopens without its server after browser restart and retains downloads', async ({ playwright, browserName, launchOptions, baseURL: upstream }, testInfo) => {
  // Stop this real origin after installation. WebKit's offline emulation itself
  // rejects service-worker responses (Playwright #42775); an unavailable origin
  // tests its actual cached navigation without that emulation bug.
  const origin = createServer((req, res) => {
    if (req.url === '/api/account/session') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ profile: { uid: 'offline-pwa-fixture' }, expiresAt: Date.now() + 86_400_000 }));
      return;
    }
    if (req.url?.startsWith('/api/account/library')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ unchanged: true }));
      return;
    }
    const proxy = request(new URL(req.url!, upstream), { method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode!, response.headers);
      response.pipe(res);
    });
    proxy.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(proxy);
  });
  await new Promise<void>(resolve => origin.listen(0, '127.0.0.1', resolve));
  const baseURL = `http://127.0.0.1:${(origin.address() as { port: number }).port}`;
  const stopOrigin = () => new Promise<void>(resolve => {
    origin.close(() => resolve()); origin.closeAllConnections();
  });
  // Keep persistent browser paths short on Windows (CacheStorage nests hashes).
  const profile = mkdtempSync(path.join(tmpdir(), 'sonora-pwa-'));
  const launch = (offline = false) => playwright[browserName].launchPersistentContext(profile, {
    ...launchOptions, headless: true, offline, viewport: { width: 1280, height: 800 },
  });
  let context = await launch();
  try {
    let page = await context.newPage();
    page.on('console', message => { if (message.text().includes('Offline app setup')) console.log(message.text()); });
    const response = await page.goto(baseURL!);
    expect(await response!.text()).not.toContain('/@vite/client');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'General', exact: true }).click();
    await page.locator('#settings-view').getByRole('button', { name: 'Downloads', exact: true }).click();
    await expect(page.locator('#downloads-view').getByTestId('offline-readiness')).toContainText('Ready to open offline');
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    const sw = await context.request.get(`${baseURL}/sw.js`);
    expect(sw.headers()['content-type']).toContain('javascript');
    expect(sw.headers()['cache-control']).toContain('no-cache');
    expect((await context.request.get(`${baseURL}/api/not-a-real-route`)).status()).toBe(404);
    expect((await context.request.get(`${baseURL}/assets/missing.js`)).status()).toBe(404);

    await page.evaluate(async () => {
      const cache = await caches.open('sonora-fullscreen-videos-v1');
      const bytes = new Uint8Array([0, 1, 2, 3, 4, 5]);
      await cache.put('/offline-video/offline0001.mp4', new Response(bytes, {
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': '6', 'Accept-Ranges': 'bytes' },
      }));
    });

    // Save a real PCM WAV and the same records used by completed downloads.
    const nativeDecodeWorks = await page.evaluate(async () => {
      const samples = 8000 * 12, buffer = new ArrayBuffer(44 + samples * 2);
      const view = new DataView(buffer);
      const write = (at: number, text: string) => [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
      write(0, 'RIFF'); view.setUint32(4, 36 + samples * 2, true); write(8, 'WAVEfmt ');
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
      view.setUint32(24, 8000, true); view.setUint32(28, 16000, true);
      view.setUint16(32, 2, true); view.setUint16(34, 16, true); write(36, 'data'); view.setUint32(40, samples * 2, true);
      for (let i = 0; i < samples; i++) view.setInt16(44 + i * 2, Math.round(1000 * Math.sin(i * Math.PI * 2 * 440 / 8000)), true);
      const blob = new Blob([buffer], { type: 'audio/wav' });
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('personal-music-player-db');
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      const tx = db.transaction(['tracks', 'downloads', 'audioBlobs'], 'readwrite');
      tx.objectStore('tracks').put({ id: 'offline-fixture', title: 'Cold start offline song', artist: 'Fixture', album: 'Tests', duration: 12, cloudKey: 'unused', format: 'wav' });
      tx.objectStore('downloads').put({ trackId: 'offline-fixture', status: 'completed', progress: 100, bytesDownloaded: blob.size, totalBytes: blob.size, downloadedAt: Date.now() });
      tx.objectStore('audioBlobs').put({ trackId: 'offline-fixture', blob, mimeType: blob.type, size: blob.size, cachedAt: Date.now() });
      await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); });
      db.close();
      // Probe the test engine directly before the restart; Windows WebKit can
      // report canPlayType('audio/wav') yet reject even a raw PCM fixture.
      const url = URL.createObjectURL(blob);
      const audio = new Audio();
      const decoded = await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), 4000);
        audio.onloadedmetadata = () => { clearTimeout(timer); resolve(true); };
        audio.onerror = () => { clearTimeout(timer); resolve(false); };
        audio.src = url;
      });
      audio.removeAttribute('src'); audio.load(); URL.revokeObjectURL(url);
      return decoded;
    });
    await context.close();
    await stopOrigin();
    await expect(fetch(baseURL)).rejects.toThrow();
    context = await launch(browserName === 'chromium');
    page = await context.newPage();
    await page.goto(baseURL!, { waitUntil: 'domcontentloaded' });
    if (browserName === 'chromium') expect(await page.evaluate(() => navigator.onLine)).toBe(false);
    const videoRange = await page.evaluate(async () => {
      const response = await fetch('/offline-video/offline0001.mp4', { headers: { Range: 'bytes=0-1' } });
      return { status: response.status, range: response.headers.get('Content-Range'), bytes: (await response.arrayBuffer()).byteLength };
    });
    expect(videoRange).toEqual({ status: 206, range: 'bytes 0-1/6', bytes: 2 });
    const offlineCovers = await page.evaluate(async () => {
      const covers = new Map<string, Request>();
      for (const name of await caches.keys()) {
        if (!name.startsWith('workbox-precache')) continue;
        for (const entry of await (await caches.open(name)).keys()) {
          const url = new URL(entry.url);
          const match = url.pathname.match(/^\/assets\/(aero|classic|comics|gotham|notebook|pink|retro)-[\w-]+\.png$/);
          if (match) covers.set(match[1], new Request(url.pathname));
        }
      }
      const available = await Promise.all([...covers].map(async ([theme, request]) => {
        const response = await fetch(request);
        const blob = await response.blob();
        return response.ok && blob.type === 'image/png' && blob.size > 0 ? theme : null;
      }));
      return available.sort();
    });
    expect(offlineCovers).toEqual(['aero', 'classic', 'comics', 'gotham', 'notebook', 'pink', 'retro']);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Appearance', exact: true }).click();
    // Load previously unused theme fonts after the real origin is stopped.
    for (const [name, font] of [['Notebook','Sonora Hand'],['Retro','Sonora Pixel']]) {
      await page.getByRole('button', {name: name+' theme', exact:true}).click();
      await expect(page.locator('html')).toHaveAttribute('data-style', name.toLowerCase());
      expect(await page.evaluate(async font => (await document.fonts.load('16px "'+font+'"')).length, font)).toBeGreaterThan(0);
    }
    await page.getByRole('button', {name:'Default theme', exact:true}).click();
    await page.getByRole('button', { name: 'Back to Settings' }).click();
    await page.getByRole('button', { name: 'General', exact: true }).click();
    await page.locator('#settings-view').getByRole('button', { name: 'Downloads', exact: true }).click();
    await expect(page.locator('#downloads-view').getByTestId('offline-readiness')).toContainText('Ready to open offline');
    await page.locator('#downloads-view').locator('[data-track-id="offline-fixture"]').scrollIntoViewIfNeeded();
    const row = page.locator('#downloads-view').locator('#track-row-offline-fixture');
    await expect(row).toContainText('Cold start offline song');
    const saved = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>(resolve => { const r = indexedDB.open('personal-music-player-db'); r.onsuccess = () => resolve(r.result); });
      const record = await new Promise<any>(resolve => { const r = db.transaction('audioBlobs').objectStore('audioBlobs').get('offline-fixture'); r.onsuccess = () => resolve(r.result); });
      const bytes = new Uint8Array(await record.blob.arrayBuffer()); db.close();
      return { size: bytes.length, signature: String.fromCharCode(...bytes.slice(0, 4)) };
    });
    expect(saved).toEqual({ size: 192044, signature: 'RIFF' });
    if (!nativeDecodeWorks && browserName === 'webkit' && process.platform === 'win32') {
      testInfo.annotations.push({ type: 'Media limitation', description: 'Windows WebKit rejects the raw PCM fixture even online. Cold offline navigation and saved audio bytes verified; playback requires Safari/macOS verification.' });
      return;
    }
    expect(nativeDecodeWorks).toBe(true);
    await row.click();
    await expect(page.locator('#bottom-player-bar').getByTitle('Playing from local IndexedDB cache')).toHaveCount(1);
    const progress = page.locator('#bottom-player-bar [role="slider"]').first();
    await expect.poll(async () => Number(await progress.getAttribute('aria-valuenow'))).toBeGreaterThan(0);
    await expect(page.getByTestId('dock-notices').getByRole('alert')).toHaveCount(0);
  } finally { await context.close(); await stopOrigin(); }
});

test('a production worker update keeps a paused native player attached until idle',async({page})=>{
 await page.addInitScript(()=>{const count=Number(sessionStorage.getItem('test-shell-starts')||0)+1;sessionStorage.setItem('test-shell-starts',String(count));});
 await page.goto('/');
 await page.waitForFunction(()=>!!navigator.serviceWorker.controller);
 await page.reload();await page.waitForLoadState('networkidle');
 const before=await page.evaluate(()=>Number(sessionStorage.getItem('test-shell-starts')));
 await page.evaluate(()=>{
  const audio=document.createElement('audio');audio.dataset.sonoraPlayer='true';audio.src='data:audio/wav;base64,UklGRg==';audio.hidden=true;document.body.append(audio);
  Object.defineProperty(navigator.serviceWorker,'controller',{configurable:true,get:()=>({scriptURL:new URL('/sw.js',location.href).href})});
  navigator.serviceWorker.dispatchEvent(new Event('controllerchange'));
 });
 await page.waitForTimeout(400);
 expect(await page.evaluate(()=>Number(sessionStorage.getItem('test-shell-starts')))).toBe(before);
 expect(await page.locator('audio[data-sonora-player]').count()).toBe(1);
 await Promise.all([page.waitForEvent('domcontentloaded'),page.evaluate(()=>{document.querySelector('audio[data-sonora-player]')?.remove();document.dispatchEvent(new Event('visibilitychange'));})]);
 await expect.poll(()=>page.evaluate(()=>Number(sessionStorage.getItem('test-shell-starts')))).toBeGreaterThan(before);
});

test('a resumed page notices a replaced worker even without a controllerchange event', async ({ page }) => {
  await page.addInitScript(() => {
    const starts = Number(sessionStorage.getItem('test-shell-starts') || 0);
    sessionStorage.setItem('test-shell-starts', String(starts + 1));
  });
  await page.goto('/');
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await page.reload();
  await page.waitForLoadState('networkidle');
  const starts = () => page.evaluate(() => Number(sessionStorage.getItem('test-shell-starts')));
  const before = await starts();

  await page.evaluate(() => {
    const audio = document.createElement('audio');
    audio.dataset.sonoraPlayer = 'true';
    audio.src = 'data:audio/wav;base64,UklGRg==';
    audio.hidden = true;
    document.body.append(audio);

    // Model a controller replacement the suspended document did not observe.
    const replacement = { scriptURL: new URL('/sw.js', location.href).href };
    Object.defineProperty(navigator.serviceWorker, 'controller', { configurable: true, value: replacement });
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await expect(page.getByText('Update ready. Sonora will restart when idle.')).toBeVisible();
  expect(await starts()).toBe(before);

  await Promise.all([
    page.waitForEvent('domcontentloaded'),
    page.evaluate(() => {
      document.querySelector('audio[data-sonora-player]')?.remove();
      document.dispatchEvent(new Event('visibilitychange'));
    }),
  ]);
  await expect.poll(starts).toBe(before + 1);
});

test('download backup streams one complete file from local storage', async ({playwright, browserName, launchOptions, baseURL}) => {
  const profile = mkdtempSync(path.join(tmpdir(), 'sonora-backup-'));
  const context = await playwright[browserName].launchPersistentContext(profile, {
    ...launchOptions, headless:true, baseURL, viewport:{width:1280, height:800},
  });
  try {
    await verifyStreamedBackup(await context.newPage(), browserName);
  } finally {
    await context.close();
    await rm(profile, {recursive:true, force:true, maxRetries:10});
  }
});

async function openBackupTestPage(page: import('@playwright/test').Page) {
  await page.route('**/api/**', route => {
    const pathname = new URL(route.request().url()).pathname;
    return route.fulfill({json: pathname === '/api/account/session'
      ? {profile:{uid:'backup-stream-fixture'}, expiresAt:Date.now() + 86_400_000}
      : {status:'ok', unchanged:true}});
  });
  await page.goto('/');
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await expect(page.getByRole('button',{name:'Downloads',exact:true})).toBeVisible();
}

async function verifyStreamedBackup(page: import('@playwright/test').Page, browserName: string) {
  await openBackupTestPage(page);
  const count = 33;
  const bytes = 4 * 1024 * 1024;
  await page.evaluate(async ({count, bytes}) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('personal-music-player-db');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    for (let index = 0; index < count; index++) {
      const entry = {id:'backup-' + String(index).padStart(2,'0'), title:'Downloaded song ' + index,
        artist:'Fixture', album:'Backup', duration:60, cloudKey:'fixture'};
      const audio = new Blob([new Uint8Array(bytes).fill(index + 1)], {type:'audio/wav'});
      const tx = db.transaction(['tracks', 'downloads', 'audioBlobs'], 'readwrite');
      tx.objectStore('tracks').put(entry);
      tx.objectStore('audioBlobs').put({trackId:entry.id, blob:audio, mimeType:audio.type, size:bytes, cachedAt:Date.now()});
      tx.objectStore('downloads').put({trackId:entry.id,status:'completed',progress:100,bytesDownloaded:bytes,totalBytes:bytes});
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('Could not save the test download.'));
      });
    }
    db.close();
  }, {count, bytes});
  await page.reload();
  await page.getByRole('button',{name:'Downloads',exact:true}).click();
  const card = page.locator('#downloads-view section').filter({has: page.getByRole('heading',{name:'Move downloads to another Sonora URL'})});
  await card.getByRole('button',{name:'Prepare backup'}).click();
  await expect(card.getByRole('status')).toHaveText(`${count} downloads ready to save.`);
  const link = card.getByRole('link',{name:'Download file'});
  await expect(link).toHaveAttribute('href', /^\/offline-backup\//);
  await expect(card.getByRole('button',{name:'Save to Files'})).toHaveCount(0);
  if (browserName !== 'webkit') await page.context().setOffline(true);
  const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
  expect(download.suggestedFilename()).toBe('Sonora-downloads.sonora-backup');
  expect(await download.failure()).toBeNull();
  const file = await open((await download.path())!, 'r');
  try {
    const header = Buffer.alloc(12);
    await file.read(header, 0, header.length, 0);
    expect(header.subarray(0, 8).toString()).toBe('SONORA01');
    const manifest = Buffer.alloc(header.readUInt32BE(8));
    await file.read(manifest, 0, manifest.length, header.length);
    const entries = JSON.parse(manifest.toString());
    expect(entries.map(({track, bytes}: {track: {id: string}; bytes: number}) => [track.id, bytes]))
      .toEqual(Array.from({length:count}, (_, index) => ['backup-' + String(index).padStart(2,'0'), bytes]));
    const audioStart = header.length + manifest.length;
    expect((await file.stat()).size).toBe(audioStart + count * bytes);
    const samples = Buffer.alloc(1);
    for (let index = 0; index < count; index++) {
      for (const offset of [index * bytes, (index + 1) * bytes - 1]) {
        await file.read(samples, 0, samples.length, audioStart + offset);
        expect(samples[0]).toBe(index + 1);
      }
    }
  } finally { await file.close(); }
}

test('download backup restores exact song bytes from a file on disk', async ({playwright, browserName, launchOptions, baseURL}) => {
  const profile = mkdtempSync(path.join(tmpdir(), 'sonora-restore-'));
  const context = await playwright[browserName].launchPersistentContext(profile, {
    ...launchOptions, headless:true, baseURL, viewport:{width:1280, height:800},
  });
  try {
    const sounds = Array.from({length:16}, (_, index) => wave(15, 330 + index * 10));
    const manifest = Buffer.from(JSON.stringify(sounds.map((sound, index) => ({
      track:{id:'restore-' + index, title:'Restored song ' + index, artist:'Fixture', album:'Backup', duration:15, cloudKey:'fixture'},
      bytes:sound.length, mime:'audio/wav',
    }))));
    const header = Buffer.alloc(12);
    header.write('SONORA01');
    header.writeUInt32BE(manifest.length, 8);
    const source = path.join(profile, 'fixture.sonora-backup');
    await writeFile(source, Buffer.concat([header, manifest, ...sounds]));

    const page = await context.newPage();
    await openBackupTestPage(page);
    await page.getByRole('button',{name:'Downloads',exact:true}).click();
    const card = page.locator('#downloads-view section').filter({has: page.getByRole('heading',{name:'Move downloads to another Sonora URL'})});
    const input = card.getByLabel('Restore backup',{exact:true});
    await input.setInputFiles(source);
    await expect(card.getByRole('status')).toHaveText('16 restored · 0 already saved or in progress');

    const readRestored = () => page.evaluate(async count => {
      const request = indexedDB.open('personal-music-player-db');
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const audio = db.transaction('audioBlobs', 'readonly').objectStore('audioBlobs');
      const records = await Promise.all(Array.from({length:count}, (_, index) => new Promise<{blob:Blob;size:number}>((resolve, reject) => {
        const lookup = audio.get('restore-' + index);
        lookup.onsuccess = () => resolve(lookup.result);
        lookup.onerror = () => reject(lookup.error);
      })));
      db.close();
      const checks = [];
      for (const {blob, size} of records) {
        const bytes = await blob.arrayBuffer();
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        checks.push({size, read:bytes.byteLength, hash:Array.from(hash, byte => byte.toString(16).padStart(2,'0')).join('')});
      }
      return checks;
    }, sounds.length);
    const expected = sounds.map(sound => ({
      size:sound.length, read:sound.length, hash:createHash('sha256').update(sound).digest('hex'),
    }));
    expect(await readRestored()).toEqual(expected);

    // A previously interrupted WebKit import can leave archive bytes under
    // completed receipts. Exercise both a matching and mismatched blob size.
    await page.evaluate(async size => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('personal-music-player-db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const tx = db.transaction('audioBlobs', 'readwrite');
      for (const [index, blob] of [
        new Blob(['SONORA01', new Uint8Array(size - 8)], {type:'audio/wav'}),
        new Blob([new Uint8Array(size + 1024)], {type:'audio/wav'}),
      ].entries()) {
        tx.objectStore('audioBlobs').put({trackId:'restore-' + index, blob, mimeType:blob.type, size, cachedAt:Date.now()});
      }
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('Could not save the damaged fixture.'));
      });
      db.close();
    }, sounds[0].length);
    await input.setInputFiles(source);
    await expect(card.getByRole('status')).toHaveText('2 restored · 14 already saved or in progress');
    expect(await readRestored()).toEqual(expected);
  } finally {
    await context.close();
    await rm(profile, {recursive:true, force:true, maxRetries:10});
  }
});
