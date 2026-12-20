import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { wave } from './fixtures/bridge-media';

test.use({ viewport: { width: 402, height: 874 }, hasTouch: true, serviceWorkers: 'block' });

const release = {
  browseId: 'MPREalbumfixture', title: 'Blueprints and Echoes', artist: 'Fixture artist', artistId: 'UCfixtureartist',
  year: 2025, artworkUrl: '/fixture-album-cover.svg',
};
const albumId = 'catalog:' + release.browseId;
const songs = ['First Impression', 'Last Echo'].map((title, index) => ({
  videoId: 'album00000' + (index + 1), title, artist: release.artist,
  album: release.title, albumId: release.browseId, artistId: release.artistId, durationSeconds: 12,
}));
const trackIds = songs.map(song => 'ytm:' + song.videoId);

function remoteLibrary() {
  return {
    offline: false, revision: 1, browseCalls: [] as string[], downloads: [] as string[],
    data: { playlists: {
      mix: { id: 'mix', title: 'My mix', trackIds: [] as string[], createdAt: 1, updatedAt: 1 },
    }, albums: {} as Record<string, { title: string; tracks: { id: string; title: string }[] }> },
  };
}

async function mockService(context: BrowserContext, remote: ReturnType<typeof remoteLibrary>) {
  await context.route('**/fixture-album-cover.svg', route => remote.offline
    ? route.abort()
    : route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#384c92"/><circle cx="34" cy="32" r="17" fill="#fa9869"/></svg>' }));
  await context.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (remote.offline) return route.abort('connectionrefused');
    if (path === '/api/account/session') {
      return route.fulfill({ json: { profile: { uid: 'album-owner', displayName: 'Fixture' }, expiresAt: Date.now() + 86_400_000 } });
    }
    if (path === '/api/account/library') {
      const { revision, changes } = route.request().postDataJSON();
      if (!changes.length && revision === remote.revision) return route.fulfill({ json: { revision, unchanged: true } });
      for (const { collection, id, value } of changes) {
        const records = (remote.data as Record<string, Record<string, unknown>>)[collection] ??= {};
        if (value === null) delete records[id];
        else records[id] = value;
      }
      if (changes.length) remote.revision++;
      return route.fulfill({ json: { revision: remote.revision, collections: remote.data } });
    }
    if (path === '/api/ytmusic/search' && url.searchParams.get('filter') === 'albums') {
      return route.fulfill({ json: { albums: [release] } });
    }
    if (path === '/api/ytmusic/browse/' + release.artistId) {
      remote.browseCalls.push('artist');
      return route.fulfill({ json: {
        browseId: release.artistId, kind: 'artist', title: release.artist,
        description: 'An artist profile with a catalog of releases.', albums: [release], songs,
      } });
    }
    if (path === '/api/ytmusic/browse/' + release.browseId) {
      const next = url.searchParams.get('continuation');
      remote.browseCalls.push(next || 'first');
      return route.fulfill({ json: {
        ...release, kind: 'album', albums: [], songs: next ? songs.slice(1) : songs.slice(0, 1),
        continuation: next ? undefined : 'album-next',
      } });
    }
    if (path.startsWith('/api/ytmusic/download/')) {
      remote.downloads.push(path.split('/').at(-1)!);
      return route.fulfill({ contentType: 'audio/wav', body: wave(12), headers: {
        'X-Audio-Complete': 'true', 'X-Audio-Duration': '12',
      } });
    }
    return route.fulfill({ json: { status: 'ok', songs: [], tracks: [], artists: [], albums: [] } });
  });
}

async function library(page: Page) {
  await page.getByRole('navigation').getByRole('button', { name: 'Library', exact: true }).click();
}

async function openFromSearch(page: Page) {
  await page.getByRole('navigation').getByRole('button', { name: 'Search', exact: true }).click();
  await page.locator('#search-view').getByRole('button', { name: 'Albums', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Search songs' }).fill(release.title);
  await page.locator('#search-view .catalog-card').filter({ hasText: release.title }).click();
  await expect(page.getByRole('heading', { name: release.title })).toBeVisible();
}

async function saveAlbum(page: Page) {
  await openFromSearch(page);
  await page.getByRole('button', { name: 'Save album', exact: true }).click();
  await page.getByRole('dialog', { name: 'Save album' }).getByRole('button', { name: 'Save to Library', exact: true }).click();
  await expect(page.getByRole('button', { name: 'In Library', exact: true })).toBeVisible();
}

async function swipeFromLeft(page: Page, dx = 140, dy = 0, during?: () => Promise<void>) {
  const pane = (await page.locator('#main-content-scroll').boundingBox())!;
  const input = await page.context().newCDPSession(page);
  try {
    const start = { x: pane.x + 16, y: pane.y + 140 };
    await input.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
    for (const progress of [.1, .3, .7, 1]) {
      const point = { x: start.x + dx * progress, y: start.y + dy * progress };
      await input.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point] });
    }
    await during?.();
    await input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await input.detach();
  }
}

test('catalog detail tabs reflect their origin and touch back returns to the previous screen', async ({ page, context }, testInfo) => {
  await mockService(context, remoteLibrary());
  await page.goto('/');
  await saveAlbum(page);
  const mobile = page.getByRole('navigation', { name: 'Main navigation' });
  const album = page.locator('#album-detail-view');
  const artist = page.locator('#artist-detail-view');
  const currentTab = (name: string) => expect(mobile.getByRole('button', { name, exact: true })).toHaveAttribute('aria-current', 'page');

  await currentTab('Search');
  await page.setViewportSize({ width: 1280, height: 874 });
  const desktop = page.getByRole('navigation', { name: 'Desktop navigation' });
  await expect(desktop.getByRole('button', { name: 'Search', exact: true })).toHaveAttribute('aria-current', 'page');
  await page.setViewportSize({ width: 402, height: 874 });

  await swipeFromLeft(page, 15, 120);
  await expect(album).toBeVisible();
  await swipeFromLeft(page);
  await expect(page.getByRole('searchbox')).toHaveValue(release.title);
  await expect(page.locator('#search-view').getByRole('button', { name: 'Albums', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await page.locator('#search-view .catalog-card').filter({ hasText: release.title }).tap();
  await album.getByRole('button', { name: release.artist + ' ↗', exact: true }).tap();
  await expect(artist).toBeVisible();
  await currentTab('Search');
  const originalArtist = (await artist.elementHandle())!;
  await page.setViewportSize({ width: 402, height: 650 });
  const releaseCard = artist.getByRole('button', { name: new RegExp(release.title) });
  await releaseCard.scrollIntoViewIfNeeded();
  const artistScroll = await page.locator('#main-content-scroll').evaluate(pane => pane.scrollTop);
  expect(artistScroll).toBeGreaterThan(0);
  await releaseCard.tap();
  await expect(album.getByRole('button', { name: 'Back to artist', exact: true })).toBeVisible();
  const artistPreview = page.locator('main[data-route-view="artist"][aria-hidden="true"]');
  await expect(artistPreview).toHaveCSS('visibility', 'hidden');
  await swipeFromLeft(page, 140, 0, async () => {
    await expect(artistPreview).toHaveClass(/gesture-preview/);
    await expect(artistPreview).toHaveCSS('visibility', 'visible');
    await expect(artistPreview).toHaveCSS('clip-path', /^inset\(0px [1-9]/);
    await expect(artistPreview.locator('h1')).toHaveText(release.artist);
    expect(await artistPreview.evaluate(pane => pane.scrollTop)).toBe(artistScroll);
    await page.screenshot({ path: testInfo.outputPath('artist-during-swipe.png') });
  });
  await expect(artist).toBeVisible();
  expect(await originalArtist.evaluate(element => element === document.querySelector('#artist-detail-view'))).toBe(true);
  expect(await page.locator('#main-content-scroll').evaluate(pane => pane.scrollTop)).toBe(artistScroll);
  await swipeFromLeft(page);
  await expect(album.getByRole('button', { name: 'Back to Search', exact: true })).toBeVisible();
  await swipeFromLeft(page);
  await expect(page.getByRole('searchbox')).toHaveValue(release.title);

  await library(page);
  await page.getByRole('tab', { name: 'Albums' }).tap();
  await page.getByRole('tabpanel', { name: 'Albums' }).getByRole('button', { name: new RegExp(release.title) }).tap();
  await expect(album).toBeVisible();
  await currentTab('Library');
  await page.setViewportSize({ width: 1280, height: 874 });
  await expect(desktop.getByRole('button', { name: 'Library', exact: true })).toHaveAttribute('aria-current', 'page');
  await page.setViewportSize({ width: 402, height: 874 });
  await swipeFromLeft(page);
  await expect(page.getByRole('tab', { name: 'Albums' })).toHaveAttribute('aria-selected', 'true');
});

test('saving a release creates a separate album with the full original track list and syncs it', async ({ page, context, browser }) => {
  const remote = remoteLibrary();
  await mockService(context, remote);
  await page.goto('/');
  await saveAlbum(page);
  await expect.poll(() => remote.data.albums[albumId]?.tracks.map(track => track.id)).toEqual(trackIds);
  expect(remote.browseCalls).toEqual(['first', 'album-next']);
  expect(Object.keys(remote.data.playlists)).toEqual(['mix']);

  await library(page);
  await page.getByRole('tab', { name: 'Playlists' }).click();
  await expect(page.getByRole('tabpanel', { name: 'Playlists' }).getByText(release.title)).toHaveCount(0);
  await page.getByRole('tab', { name: 'Albums' }).click();
  const card = page.getByRole('tabpanel', { name: 'Albums' }).getByRole('button', { name: new RegExp(release.title) });
  await expect(card).toBeVisible();
  await expect(card.locator('img')).toBeVisible();
  await card.click();
  await expect(page.locator('#album-detail-view .track-row-slot')).toHaveCount(2);
  await page.getByRole('button', { name: 'In Library', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Save album' });
  await expect(picker).toBeVisible();
  await expect.poll(async () => Math.round((await picker.boundingBox())?.y ?? 0)).toBe(874 / 2);
  await page.touchscreen.tap(200, 400);
  await expect(picker).toHaveCount(0);
  await expect(page.getByRole('heading', { name: release.title })).toBeVisible();
  await page.getByRole('button', { name: 'In Library', exact: true }).click();
  await picker.getByRole('button', { name: 'My mix', exact: true }).click();
  await expect.poll(() => remote.data.playlists.mix.trackIds).toEqual(trackIds);
  expect(remote.data.albums[albumId].tracks.map(track => track.id)).toEqual(trackIds);
  await page.getByRole('button', { name: 'Back to Library' }).click();
  await expect(page.getByRole('tab', { name: 'Albums' })).toHaveAttribute('aria-selected', 'true');

  const otherDevice = await browser.newContext({ viewport: { width: 402, height: 874 }, serviceWorkers: 'block' });
  try {
    await mockService(otherDevice, remote);
    const otherPage = await otherDevice.newPage();
    await otherPage.goto(page.url());
    await library(otherPage);
    await otherPage.getByRole('tab', { name: 'Albums' }).click();
    await expect(otherPage.getByRole('tabpanel', { name: 'Albums' }).getByText(release.title, { exact: true })).toBeVisible();
  } finally { await otherDevice.close(); }
});

test('saved albums load from the device and play their downloaded tracks during an outage', async ({ page, context }) => {
  const remote = remoteLibrary();
  await mockService(context, remote);
  await page.goto('/');
  await saveAlbum(page);
  await page.getByRole('button', { name: 'Download album', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Remove album download', exact: true })).toBeVisible();
  expect(remote.downloads.sort()).toEqual(songs.map(song => song.videoId).sort());

  const cover = page.locator('.album-profile-art img');
  await expect(cover).toHaveAttribute('src', /^blob:/);
  await page.evaluate(async id => {
    const path = '/src/lib/offline/OfflineManager.ts';
    await (await import(path)).offlineManager.removeTrackDownload(id);
  }, trackIds[0]);
  remote.offline = true;
  await page.reload();
  await expect(page.getByRole('button', { name: /Offline mode/ })).toBeVisible();
  const previousCatalogRequests = remote.browseCalls.length;
  await library(page);
  await page.getByRole('tab', { name: 'Albums' }).click();
  await page.getByRole('tabpanel', { name: 'Albums' }).getByText(release.title, { exact: true }).click();
  await expect(page.locator('.album-profile-art img')).toHaveAttribute('src', /^blob:/);
  await expect(page.locator('#album-detail-view .track-row-slot')).toHaveCount(2);
  const first = page.locator('#album-detail-view [data-track-id="' + trackIds[0] + '"] .track-row');
  const second = page.locator('#album-detail-view [data-track-id="' + trackIds[1] + '"] .track-row');
  await expect(first).toHaveAttribute('data-offline-unavailable', 'true');
  await expect(second).not.toHaveAttribute('data-offline-unavailable', 'true');
  await page.locator('#album-detail-view').getByRole('button', { name: 'Play', exact: true }).click();
  await expect.poll(() => page.evaluate(async () => {
    const path = '/src/lib/audio/PlayerEngine.ts';
    const state = (await import(path)).playerEngine.getState();
    return { id: state.currentTrack?.id, playing: state.isPlaying, source: state.playbackSource };
  })).toEqual({ id: trackIds[1], playing: true, source: 'local' });
  expect(remote.browseCalls.length).toBe(previousCatalogRequests);

  await page.getByRole('button', { name: 'In Library', exact: true }).click();
  await page.getByRole('button', { name: 'Remove from Library', exact: true }).click();
  await expect(page.getByRole('tabpanel', { name: 'Albums' }).getByText(release.title)).toHaveCount(0);
  expect(await page.evaluate(async id => {
    const path = '/src/lib/db.ts';
    return (await (await import(path)).dbService.getDownloadState(id))?.status;
  }, trackIds[1])).toBe('completed');
});

test('recent album and artist pages reopen with their content and no repeat browse request', async ({ page, context }) => {
  const remote = remoteLibrary();
  await mockService(context, remote);
  await page.goto('/');
  await openFromSearch(page);
  await page.getByRole('button', { name: 'Load more songs' }).click();
  const album = page.locator('#album-detail-view');
  await expect(album.locator('.track-row-slot')).toHaveCount(2);

  await album.getByRole('button', { name: release.artist + ' ↗', exact: true }).click();
  const artist = page.locator('#artist-detail-view');
  const mobileNav = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(mobileNav.getByRole('button', { name: 'Search', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(mobileNav.getByRole('button', { name: 'Library', exact: true })).not.toHaveAttribute('aria-current');
  await expect(artist.getByText('An artist profile with a catalog of releases.')).toBeVisible();
  await artist.getByRole('button', { name: new RegExp(release.title) }).click();
  await expect(album.locator('.track-row-slot')).toHaveCount(2);
  await expect(album.getByRole('status', { name: 'Loading album' })).toHaveCount(0);
  await album.getByRole('button', { name: 'Back to artist' }).click();
  await expect(artist.getByText('An artist profile with a catalog of releases.')).toBeVisible();
  await expect(artist.getByRole('status', { name: 'Loading artist' })).toHaveCount(0);
  expect(remote.browseCalls).toEqual(['first', 'album-next', 'artist']);
});

test('the expanded player clears the status bar and opens the current album from the cover', async ({ page, context }, testInfo) => {
  await mockService(context, remoteLibrary());
  await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
  await page.goto('/');
  await page.locator('html').evaluate(root => root.style.setProperty('--safe-top', '62px'));
  await openFromSearch(page);
  await page.locator('#album-detail-view').getByRole('button', { name: 'Play', exact: true }).tap();
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Home', exact: true }).tap();
  await page.locator('.mini-track').tap();

  const player = page.getByRole('dialog', { name: 'Now playing' });
  const header = player.locator('.now-playing-header');
  await expect.poll(async () => Math.round((await header.boundingBox())?.y ?? 0)).toBe(62 + 24 + 22);
  const cover = player.getByRole('button', { name: 'Open album ' + release.title });
  await expect(cover).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('iphone-16-pro-expanded-player.png'), animations: 'disabled' });
  const bounds = (await cover.boundingBox())!;
  const x = bounds.x + bounds.width * .6;
  const y = bounds.y + bounds.height * .5;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 85, y, { steps: 8 });
  await page.mouse.up();
  await expect(player).toBeVisible();
  await expect(page.locator('#album-detail-view')).toHaveCount(0);
  await cover.tap();
  await expect(player).toHaveCount(0);
  await expect(page.getByRole('heading', { name: release.title })).toBeVisible();
  await expect(page.locator('.mini-track')).toContainText('First Impression');
});

test('an incomplete album response offers retry and the recovered tracks are cached', async ({ page, context }) => {
  const remote = remoteLibrary();
  await mockService(context, remote);
  await page.route('**/api/ytmusic/browse/' + release.browseId, route =>
    route.fulfill({ json: { ...release, kind: 'album', songs: [], albums: [] } }), { times: 1 });

  await page.goto('/');
  await openFromSearch(page);
  const album = page.locator('#album-detail-view');
  await expect(album.getByRole('alert')).toContainText('album');
  await album.getByRole('button', { name: 'Try again' }).click();
  await expect(album.getByRole('button', { name: 'Play', exact: true })).toBeEnabled();
  await expect(album.locator('.track-row-slot')).toHaveCount(1);
  await page.reload();
  await openFromSearch(page);
  await expect(album.locator('.track-row-slot')).toHaveCount(1);
  expect(remote.browseCalls).toEqual(['first']);
});

test('a previously cached album with no tracks is recovered on open', async ({ page, context }) => {
  const remote = remoteLibrary();
  await mockService(context, remote);
  await page.goto('/');
  await page.evaluate(async release => {
    const modulePath = '/src/lib/db.ts';
    const { dbService } = await import(modulePath);
    await dbService.setSetting('catalog:page:' + release.browseId + ':', {
      ...release, kind: 'album', songs: [], albums: [], cachedAt: Date.now(),
    });
  }, release);
  await openFromSearch(page);
  await expect(page.locator('#album-detail-view .track-row-slot')).toHaveCount(1);
  expect(remote.browseCalls).toEqual(['first']);
});
