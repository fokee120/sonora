import { expect, test } from '@playwright/test';
import { wave } from './fixtures/bridge-media';

test.use({ serviceWorkers: 'block', viewport: { width: 402, height: 874 } });

for (const cancelled of [false, true]) {
  test(cancelled ? 'a cancelled download stays cancelled after a verified reconnect'
    : 'a download interrupted by disconnection resumes after a verified reconnect', async ({ page }) => {
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === '/api/account/session'
        ? { profile: { uid: 'download-recovery-fixture' }, expiresAt: Date.now() + 86_400_000 }
        : { status: 'ok', unchanged: true } });
    });
    let attempts = 0;
    let releaseFirst!: () => void;
    const firstTransfer = new Promise<void>(resolve => { releaseFirst = resolve; });
    await page.route('**/api/ytmusic/download/**', async route => {
      if (++attempts === 1) {
        await firstTransfer;
        await route.abort('internetdisconnected');
      } else {
        await route.fulfill({ contentType: 'audio/wav', body: wave(12) });
      }
    });

    await page.goto('/');
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
    const trackId = 'ytm:abcdefghijk';
    const request = page.waitForRequest('**/api/ytmusic/download/**');
    await page.evaluate(async id => {
      const path = '/src/lib/offline/OfflineManager.ts';
      const { offlineManager } = await import(path);
      await offlineManager.downloadTrack({
        id, source: 'ytmusic', sourceId: 'abcdefghijk', cloudKey: 'ytmusic://abcdefghijk',
        title: 'Retry fixture', artist: 'Fixture', album: 'Fixture', duration: 12,
      });
    }, trackId);
    try {
      await request;
      await page.evaluate(async () => {
        const path = '/src/lib/serverConnection.ts';
        Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
        (await import(path)).markNetworkOffline();
      });
    } finally {
      releaseFirst();
    }

    const progress = () => page.evaluate(async id => {
      const path = '/src/lib/offline/OfflineManager.ts';
      const { offlineManager } = await import(path);
      return offlineManager.getDownloadState(id)?.status;
    }, trackId);
    await expect.poll(progress, { timeout: 3000 }).toBe('queued');
    expect(attempts).toBe(1);
    expect(await page.evaluate(async ({ id, cancelled }) => {
      const dbPath = '/src/lib/db.ts';
      const { dbService } = await import(dbPath);
      if (cancelled) {
        const workerPath = '/src/lib/offline/OfflineManager.ts';
        (await import(workerPath)).offlineManager.cancelDownload(id);
      }
      return (await dbService.getDownloadState(id))?.status;
    }, { id: trackId, cancelled })).toBe(cancelled ? undefined : 'queued');
    expect(await page.evaluate(async () => {
      const path = '/src/lib/serverConnection.ts';
      return { online: await (await import(path)).reconnectToServer(), device: navigator.onLine };
    })).toEqual({ online: true, device: false });
    if (cancelled) {
      expect(await progress()).toBeUndefined();
      expect(attempts).toBe(1);
      return;
    }
    await expect.poll(progress).toBe('completed');
    expect(attempts).toBe(2);
    expect(await page.evaluate(async id => {
      const path = '/src/lib/offline/OfflineManager.ts';
      return !!await (await import(path)).offlineManager.audioStorage.get(id);
    }, trackId)).toBe(true);
  });
}

test('a restored offline playlist recovers saved files without resuming old bulk network requests', async ({ page }) => {
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ json: path === '/api/account/session'
      ? { profile: { uid: 'retained-audio-fixture' }, expiresAt: Date.now() + 86_400_000 }
      : { status: 'ok', unchanged: true, tracks: [], artists: [], albums: [], songs: [] } });
  });
  const requests: string[] = [];
  await page.route('**/api/ytmusic/download/**', route => {
    requests.push(new URL(route.request().url()).pathname.split('/').at(-1)!);
    return route.fulfill({ contentType: 'audio/wav', body: wave(12) });
  });
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  const ids = ['abcdefghijk', 'mnopqrstuvw', 'xyzyxwvuuts'];
  await page.evaluate(async ({ ids, complete, truncated }) => {
    const path = '/src/lib/db.ts';
    const { dbService, getDB } = await import(path);
    const tracks = ids.map((id, i) => ({
      id: 'ytm:' + id, source: 'ytmusic', sourceId: id, cloudKey: 'ytmusic://' + id,
      title: 'Recovery song ' + (i + 1), artist: 'Fixture', album: 'Fixture', duration: 12,
    }));
    await dbService.saveTracks(tracks);
    await dbService.saveAudioBlob(tracks[0].id, new Blob([new Uint8Array(complete)], { type: 'audio/wav' }));
    await dbService.saveAudioBlob(tracks[1].id, new Blob([new Uint8Array(truncated)], { type: 'audio/wav' }));
    const db = await getDB();
    await db.put('playlists', {
      id: 'restored-playlist', title: 'Restored playlist', keepDownloaded: true,
      trackIds: tracks.map(track => track.id), createdAt: 1, updatedAt: 1,
    });
    for (const track of tracks) {
      await db.put('downloads', { trackId: track.id, status: 'queued', progress: 0, bytesDownloaded: 0, totalBytes: 0, savedSeparately: false });
    }
  }, { ids, complete: [...wave(12)], truncated: [...wave(2)] });
  await page.reload();
  const states = () => page.evaluate(async ids => {
    const path = '/src/lib/db.ts';
    const { dbService } = await import(path);
    return Promise.all(ids.map(async id => (await dbService.getDownloadState('ytm:' + id))?.status));
  }, ids);
  await expect.poll(states).toEqual(['completed', 'failed', undefined]);
  expect(requests).toEqual([]);

  await page.evaluate(async () => {
    const dbPath = '/src/lib/db.ts';
    const managerPath = '/src/lib/offline/OfflineManager.ts';
    const { dbService } = await import(dbPath);
    const { offlineManager } = await import(managerPath);
    const playlist = await dbService.getPlaylist('restored-playlist');
    await offlineManager.downloadPlaylist(playlist, await dbService.getAllTracks());
  });
  await expect.poll(states).toEqual(['completed', 'completed', 'completed']);
  expect(requests.sort()).toEqual(ids.slice(1).sort());
});

test('an account switch aborts the old download and restores the new account receipts', async ({ page }) => {
  let sessionUid = 'download-owner-a';
  await page.context().route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ json: path === '/api/account/session'
      ? { profile: { uid: sessionUid }, expiresAt: Date.now() + 86_400_000 }
      : { status: 'ok', unchanged: true } });
  });
  let releaseTransfer!: () => void;
  let startedTransfer!: () => void;
  const transferGate = new Promise<void>(resolve => { releaseTransfer = resolve; });
  const transferStarted = new Promise<void>(resolve => { startedTransfer = resolve; });
  await page.context().route('**/api/ytmusic/download/**', async route => {
    startedTransfer();
    await transferGate;
    await route.abort('internetdisconnected').catch(() => {});
  });

  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  const oldTrackId = 'ytm:abcdefghijk';
  await page.evaluate(async id => {
    const offlinePath = '/src/lib/offline/OfflineManager.ts';
    const { offlineManager } = await import(offlinePath);
    void offlineManager.downloadTrack({
      id, source: 'ytmusic', sourceId: 'abcdefghijk', cloudKey: 'ytmusic://abcdefghijk',
      title: 'Owner A fixture', artist: 'Fixture', album: 'Fixture', duration: 12,
    });
  }, oldTrackId);
  await transferStarted;

  const switchTab = await page.context().newPage();
  await switchTab.goto('/');
  await expect(switchTab.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();

  const newTrackId = 'ytm:mnopqrstuvw';
  await page.evaluate(async id => {
    const track = {
      id, source: 'ytmusic', sourceId: 'mnopqrstuvw', cloudKey: 'ytmusic://mnopqrstuvw',
      title: 'Owner B fixture', artist: 'Fixture', album: 'Fixture', duration: 12,
    };
    const dbPath = '/src/lib/db.ts';
    const { getDB } = await import(dbPath);
    const db = await getDB();
    await db.put('settings', { key: 'cloud:local:download-owner-b', value: {
      collections: { tracks: { [id]: track }, playlists: {}, favorites: {}, history: {}, albums: {}, artists: {}, preferences: {} },
      downloads: [{ trackId: id, status: 'completed', progress: 100, bytesDownloaded: 64, totalBytes: 64, downloadedAt: 1 }],
    }, updatedAt: Date.now() });
  }, newTrackId);
  sessionUid = 'download-owner-b';
  const switchedTabReload = switchTab.waitForNavigation();
  await switchTab.evaluate(() => {
    const accountPath = '/src/lib/cloudAccount.ts';
    void import(accountPath).then(({ acceptCloudSession }) =>
      acceptCloudSession({ uid: 'download-owner-b' }, Date.now() + 86_400_000, 'approved'));
  });
  await switchedTabReload;

  const cachedStatuses = () => page.evaluate(async ({ oldTrackId, newTrackId }) => {
    const offlinePath = '/src/lib/offline/OfflineManager.ts';
    const { offlineManager } = await import(offlinePath);
    return {
      old: offlineManager.getDownloadState(oldTrackId)?.status ?? null,
      current: offlineManager.getDownloadState(newTrackId)?.status ?? null,
    };
  }, { oldTrackId, newTrackId });
  await expect.poll(cachedStatuses).toEqual({ old: null, current: 'completed' });

  releaseTransfer();
  await expect.poll(cachedStatuses).toEqual({ old: null, current: 'completed' });
  expect(await page.evaluate(async ({ oldTrackId, newTrackId }) => {
    const dbPath = '/src/lib/db.ts';
    const { dbService } = await import(dbPath);
    return {
      old: await dbService.getDownloadState(oldTrackId),
      current: (await dbService.getDownloadState(newTrackId))?.status,
    };
  }, { oldTrackId, newTrackId })).toEqual({ old: undefined, current: 'completed' });
  await switchTab.close();
});
