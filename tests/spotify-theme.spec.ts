import { test, expect, type Page } from '@playwright/test';
import { wave } from './fixtures/bridge-media';

test.use({ serviceWorkers: 'block', viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true });
const uid = 'spotify-ui-fixture';
const colors = ['#5f796d', '#d07b5e', '#6d719c', '#8f5a37', '#537499', '#a67175', '#84a382', '#bb9047'];
const playlistNames = ['Slow afternoons', 'Crystals', 'On the road', 'Before sunrise', 'The other side', 'City lights', 'Late arrivals', 'Millennium'];
const fixture = playlistNames.map((title, index) => {
  const sourceId = ('song' + index).padEnd(11, '0');
  return {
    id: 'ytm:' + sourceId, source: 'ytmusic', sourceId, cloudKey: 'ytmusic://' + sourceId,
    title: index === 1 ? 'A song with a very long title that has to fit inside the player' : ['First Light','', 'Silent City','Daybreak','Gold Hour','Turning Point','Coming Home','Outro'][index],
    artist: 'Studio ' + (index + 1), album: 'Volume ' + (index + 1), duration: 90,
    artistId: 'UCfixture' + index, albumId: 'MPREfixture' + index, artworkUrl: '/spotify-fixture-' + index + '.svg',
  };
});
const entries = <T extends { id: string }>(rows: T[]) => Object.fromEntries(rows.map(row => [row.id, row]));
const playlists = playlistNames.map((title, index) => ({
  id: 'mix-' + index, title, artworkUrl: fixture[index].artworkUrl, trackIds: [...fixture.slice(index), ...fixture.slice(0, index)].map(track => track.id),
  description: index === 0 ? 'A collection for the drive home' : undefined, createdAt: 1, updatedAt: 99 - index,
}));
const plays = fixture.map((track, index) => ({ id: 'history-' + index, trackId: track.id, track, playedAt: Date.now() - index * 100_000 }));
const album = (track = fixture[0]) => ({ browseId: track.albumId, title: track.album, artist: track.artist, artistId: track.artistId, artworkUrl: track.artworkUrl, year: 2025 });
const card = (track: typeof fixture[number]) => ({ ...track, videoId: track.sourceId, durationSeconds: track.duration, thumbnailUrl: track.artworkUrl });

async function prepare(page: Page, spotify = true, serverReachable = () => true) {
  let libraryRevision = 1;
  const library: Record<string, Record<string, unknown>> = { tracks: entries(fixture), playlists: entries(playlists), history: entries(plays) };
  await page.addInitScript(({ spotify }) => {
    if (spotify && !localStorage.getItem('sonora:appearance:v1')) localStorage.setItem('sonora:appearance:v1', JSON.stringify({ preset: 'default', style: 'spotify' }));
    document.addEventListener('DOMContentLoaded', () => {
      document.documentElement.style.setProperty('--safe-top', '47px');
      document.documentElement.style.setProperty('--safe-bottom', '29px');
    });
  }, { spotify });
  await page.route(/\/spotify-fixture-[0-7]\.svg$/, route => {
    const index = +route.request().url().match(/(\d)\.svg$/)![1];
    return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><rect width="400" height="400" fill="' + colors[index]
      + '"/><path d="M0 280L170 105 400 239V400H0Z" fill="#33324e"/><circle cx="265" cy="137" r="69" fill="#f7ce93"/><path d="M0 329L180 226 400 364V400H0Z" fill="#151822"/><text x="30" y="56" fill="#fff" font-family="sans-serif" font-size="19">VOL. ' + (index + 1) + '</text></svg>' });
  });
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === '/api/health' && !serverReachable()) return route.fulfill({ status: 503 });
    if (path === '/api/account/session') return route.fulfill({ json: { profile: { uid, displayName: 'Listener' }, expiresAt: Date.now() + 86_400_000 } });
    if (path === '/api/account/library') {
      const { revision, changes = [] } = route.request().postDataJSON();
      if (!changes.length && revision === libraryRevision) return route.fulfill({ json: { unchanged: true, revision } });
      for (const { collection, id, value } of changes) {
        const rows = library[collection] ??= {};
        if (value === null) delete rows[id];
        else rows[id] = value;
      }
      if (changes.length) libraryRevision++;
      return route.fulfill({ json: { revision: libraryRevision, collections: library } });
    }
    if (path.startsWith('/api/account/profile/')) return route.fulfill({ json: {
      id: uid, name: 'Listener', picture: '/spotify-fixture-4.svg', followers: 9, following: 6, history: [], recap: [],
      settings: { name: 'Listener', publicPlaylists: playlists.map(item => item.id), historyPublic: true },
      playlists: playlists.map(item => ({ ...item, trackCount: item.trackIds.length })),
    } });
    if (path.includes('/stream/')) return route.fulfill({ contentType: 'audio/wav', body: wave(90) });
    if (path === '/api/lyrics') return route.fulfill({ json: { text: 'The lights came on\nWe kept driving' } });
    if (path.endsWith('/search')) return route.fulfill({ json: { songs: fixture.map(card), albums: [album()], artists: [{ browseId: fixture[0].artistId, name: fixture[0].artist, artworkUrl: fixture[0].artworkUrl }] } });
    if (path.includes('/browse/')) return route.fulfill({ json: { ...album(), kind: 'album', songs: [card(fixture[0])], albums: [] } });
    if (path.includes('/radio/')) {
      const seed = path.split('/').pop()!.charAt(4);
      const songs = fixture.slice(0, 3).map((track, index) => ({
        ...card(track), videoId: ('radio' + seed + index).padEnd(11, '0'), title: 'Radio song ' + (index + 1),
      }));
      return route.fulfill({ json: { songs } });
    }
    return route.fulfill({ json: { status: 'ok', enabled: false, songs: [], albums: [], artists: [] } });
  });
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-style', spotify ? 'spotify' : 'classic');
}

test.describe('Spotify desktop Now Playing', () => {
  test.use({ viewport: { width: 1190, height: 955 }, isMobile: false, hasTouch: false, reducedMotion: 'reduce' });

  test('keeps the square cover and all controls visible when the window shrinks', async ({ page }, info) => {
    await prepare(page);
    await page.evaluate(() => {
      document.documentElement.style.removeProperty('--safe-top');
      document.documentElement.style.removeProperty('--safe-bottom');
    });
    const navigation = page.getByRole('navigation', { name: 'Desktop navigation' });
    await navigation.getByRole('button', { name: 'Library', exact: true }).click();
    const main = page.locator('#main-content-scroll');
    await main.getByRole('button', { name: /Slow afternoons Playlist/ }).click();
    await main.getByRole('group', { name: 'First Light by Studio 1', exact: true }).press('Enter');
    await page.getByRole('button', { name: 'Open player for First Light', exact: true }).click();
    const player = page.getByRole('dialog', { name: 'Now playing', exact: true });
    await expect(player).toBeVisible();
    const header = player.locator('.now-playing-header');
    await expect(header.getByRole('button', { name: 'Open fullscreen listening', exact: true })).toBeVisible();
    await expect(header.getByRole('button', { name: 'Now playing options' })).toBeVisible();
    await expect(player.getByRole('button', { name: 'Share song', exact: true })).toHaveCount(0);
    await expect(header.getByRole('button',{name:'Lyrics',exact:true})).toHaveCount(0);
    await expect(player).toHaveCSS('outline-style', 'none');
    await page.keyboard.press('Tab');
    await expect(player.getByTitle('Minimize player')).toBeFocused();
    await player.focus();

    for (const viewport of [{ width: 1190, height: 955 }, { width: 900, height: 600 }, { width: 800, height: 360 }]) {
      await page.setViewportSize(viewport);
      const layout = () => player.evaluate(el => {
        const box = (selector: string) => el.querySelector(selector)!.getBoundingClientRect();
        const sheet = el.getBoundingClientRect();
        const cover = box('.player-artwork');
        const heading = box('.player-song-heading');
        const footer = box('.player-footer');
        return {
          square: Math.abs(cover.width - cover.height) < 1,
          coverVisible: cover.width > 120 && cover.top >= sheet.top && cover.bottom <= sheet.bottom,
          controlsBesideCover: heading.left >= cover.right + 12,
          footerFits: footer.width > 0 && footer.bottom <= Math.min(sheet.bottom, innerHeight) - 8,
        };
      });
      await expect.poll(layout).toEqual({ square: true, coverVisible: true, controlsBesideCover: true, footerFits: true });
      await expect(header.getByRole('button', { name: 'Now playing options' })).toBeInViewport({ ratio: 1 });
      await expect(player.getByRole('button', { name: /Lyrics preview/ })).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: info.outputPath('player-' + viewport.height + '.png'), animations: 'disabled' });
    }

    await player.getByRole('button', { name: /Lyrics preview/ }).click();
    const lyrics = page.getByRole('dialog', { name: 'Lyrics', exact: true });
    await expect(lyrics).toBeVisible();
    await lyrics.getByRole('button', { name: 'Close lyrics' }).click();
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'share', { value: async ({ url }: ShareData) => {
        document.body.dataset.sharedSong = url;
      } });
    });
    await header.getByRole('button', { name: 'Now playing options' }).click();
    const options = page.getByRole('dialog', { name: 'Now playing options' });
    await options.getByRole('button', { name: 'Share song', exact: true }).click();
    await expect(page.locator('body')).toHaveAttribute('data-shared-song', /\/share\/song\/song0000000\?/);
    await expect(options).toHaveCount(0);
    await player.getByTitle('Queue', { exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Play Queue' })).toBeVisible();
  });
});

test('Spotify playlist tint recovers after the server reconnects while Safari still reports offline', async ({ page }) => {
  let reachable = false;
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  });
  const artworkUrl = '/qa-reconnect-cover.svg';
  await page.route('**' + artworkUrl, route => route.fulfill({
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#2266aa"/></svg>',
  }));
  await prepare(page, true, () => reachable);
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(navigation).toBeVisible();
  await page.evaluate(async artworkUrl => {
    const modulePath = '/src/lib/db.ts';
    const { dbService } = await import(modulePath);
    await dbService.savePlaylist({ id: 'reconnect-mix', title: 'Offline mix', artworkUrl, trackIds: [], createdAt: 1, updatedAt: 1 });
  }, artworkUrl);
  await page.reload();
  await navigation.getByRole('button', { name: 'Your Library' }).click();
  await page.locator('[data-playlist-id="reconnect-mix"] .playlist-library-open').click();
  const collection = page.locator('.spotify-collection').filter({ has: page.getByRole('heading', { name: 'Offline mix', exact: true }) });
  const getTint = () => collection.evaluate(element => getComputedStyle(element).getPropertyValue('--spotify-collection-tone').trim());
  await expect.poll(getTint).toBe('49 53 78');

  reachable = true;
  expect(await page.evaluate(async () => {
    const modulePath = '/src/lib/serverConnection.ts';
    return { connected: await (await import(modulePath)).reconnectToServer(), browserOnline: navigator.onLine };
  })).toEqual({ connected: true, browserOnline: false });
  await expect.poll(getTint).toBe('36 76 116');
});

test('Spotify theme layouts, cover color, library, search, and playback', async ({ page }, info) => {
  test.setTimeout(80_000);
  await prepare(page);
  const main = page.locator('#main-content-scroll');
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  const shot = async (name: string) => {
    const animated = page.locator('#main-content-scroll, .overlay-surface:visible');
    await expect.poll(() => animated.evaluateAll(nodes => nodes.every(node => {
      const transform = getComputedStyle(node).transform;
      if (transform === 'none') return true;
      const matrix = new DOMMatrix(transform);
      return Math.abs(matrix.m41) < 1 && Math.abs(matrix.m42) < 1 && Math.abs(matrix.m11 - 1) < .01;
    }))).toBe(true);
    await page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled' });
  };
  const home = main.locator('#home-view');
  await expect(home.locator('.spotify-shortcuts button')).toHaveCount(8);
  await expect(home.getByRole('region', { name: 'Your playlists' })).toBeVisible();
  await expect.poll(() => home.locator('.spotify-shortcuts img').evaluateAll(images => images.filter(image => (image as HTMLImageElement).naturalWidth > 0).length)).toBe(8);
  await shot('01-home');
  await home.getByRole('button', { name: 'Open profile menu' }).click();
  const drawer = page.getByRole('dialog', { name: 'Profile menu' });
  await expect(drawer).toBeVisible();
  await shot('02-drawer');
  await drawer.getByRole('button', { name: /View profile/ }).click();
  await expect(main.getByRole('heading', { name: 'Listener', exact: true })).toBeVisible();
  await expect(main.getByRole('heading', { name: 'Recently played artists' })).toBeVisible();
  await shot('03-profile');
  await nav.getByRole('button', { name: 'Your Library' }).click();
  await expect(main.getByRole('heading', { name: 'Your Library' })).toBeVisible();
  await shot('04-library-list');
  await main.getByRole('button', { name: 'Show grid view' }).click();
  await expect(main.locator('#library-view')).toHaveAttribute('data-spotify-grid', 'true');
  await expect.poll(async () => (await main.locator('.playlist-row-art').first().boundingBox())?.width ?? 0).toBeGreaterThan(160);
  await shot('05-library-grid');
  await main.getByRole('button', { name: 'Show list view' }).click();
  await main.getByRole('button', { name: /Slow afternoons Playlist/ }).click();
  await expect(main.getByRole('heading', { name: 'Slow afternoons', exact: true })).toBeVisible();
  await expect.poll(() => main.locator('.spotify-collection-art img').evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await expect(main.getByRole('button', { name: 'Manage playlists for First Light' }).locator('.spotify-save-check')).toHaveCSS('background-color', 'rgb(30, 215, 96)');
  await shot('06-playlist');
  await main.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect(main.locator('.spotify-collection-nav')).toHaveAttribute('data-collapsed', 'true');
  await expect(main.locator('.spotify-collection-nav')).toContainText('Slow afternoons');
  await main.evaluate(node => { node.scrollTop = 0; });
  await main.getByLabel('Sort playlist').selectOption('custom');
  await main.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(main.getByRole('button', { name: /Move First Light/ })).toBeVisible();
  await main.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(main.getByLabel('Sort playlist')).toHaveValue('custom');
  await main.getByRole('button', { name: 'Play playlist' }).click();
  await expect(page.locator('.mini-track')).toHaveAttribute('aria-label', 'Open player for First Light');
  await expect(page.locator('.mini-play')).toHaveAttribute('aria-label', 'Pause');
  await expect(page.locator('.mini-player-content')).toHaveCSS('height', '56px');
  await expect(page.locator('.spotify-mini-save .spotify-save-check')).toHaveCSS('background-color', 'rgb(30, 215, 96)');
  await expect(page.locator('.mini-play .lucide-pause rect').first()).toHaveCSS('transform', 'matrix(0.86, 0, 0, 1, 0, 0)');
  await expect(page.locator('.mini-deck-art [data-page="front"] .mini-cover-image')).toHaveCSS('border-radius', '5px');
  await expect(page.locator('.mini-track')).toHaveCSS('border-radius', '0px');
  await expect(page.locator('.seek-compact')).toHaveCSS('margin-left', '0px');
  await expect(page.locator('.seek-compact')).toHaveCSS('left', '6px');
  await expect(page.locator('.seek-compact')).toHaveCSS('right', '6px');
  await expect(nav.getByRole('button')).toHaveText(['Home', 'Search', 'Your Library', 'Create']);
  const libraryTabBox = (await nav.getByRole('button', { name: 'Your Library' }).boundingBox())!;
  expect(874 - libraryTabBox.y - libraryTabBox.height).toBeLessThan(40);
  await expect.poll(() => page.locator('#bottom-player-bar').evaluate(el => getComputedStyle(el).getPropertyValue('--spotify-artwork-tone'))).not.toBe('49 53 78');
  await shot('07-mini-player');
  await page.locator('.mini-track').click();
  const expanded = page.getByRole('dialog', { name: 'Now playing', exact: true });
  await expect(expanded.getByText('Slow afternoons', { exact: true })).toBeVisible();
  await expect(expanded.getByRole('button', { name: /Lyrics preview/ })).toBeVisible();
  await shot('08-now-playing');
  await expanded.getByRole('button', { name: /Lyrics preview/ }).click();
  await expect(page.getByRole('dialog', { name: 'Lyrics', exact: true })).toBeVisible();
  await shot('08b-lyrics');
  await page.getByRole('button', { name: 'Close lyrics', exact: true }).click();
  await expanded.getByTitle('Next track').click();
  await expect(expanded.getByRole('button', { name: /Open source playlist for A song with a very long title/ })).toBeVisible();
  await expanded.getByRole('button', { name: 'Now playing options' }).click();
  await expect(page.getByRole('dialog', { name: 'Now playing options' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Now playing options' })).toHaveCount(0);
  await shot('08c-long-title');
  await expanded.getByTitle('Minimize player').click();
  await expect(expanded).toHaveCount(0);
  await nav.getByRole('button', { name: 'Home', exact: true }).click();
  await shot('08d-home-with-dock');
  await main.locator('#spotify-recents').scrollIntoViewIfNeeded();
  await shot('08e-home-scrolled');
  const stations = main.getByRole('region', { name: 'Recommended Stations' });
  await expect(stations.getByRole('button', { name: /Radio/ }).first()).toBeVisible();
  await stations.scrollIntoViewIfNeeded();
  await shot('08f-home-stations');
  await stations.getByRole('button', { name: /Studio 2 Radio/ }).click();
  await expect(page.locator('#bottom-player-bar')).toContainText('Radio song 1');
  await page.locator('#bottom-player-bar').getByRole('button', { name: 'Open player for Radio song 1' }).click();
  await expanded.getByTitle('Next track').click();
  await expect(expanded.locator('.player-song-heading')).toContainText('Radio song 2');
  await expanded.getByTitle('Minimize player').click();

  await nav.getByRole('button', { name: 'Search' }).click();
  const input = main.getByRole('searchbox', { name: 'Search songs' });
  const sources = main.getByRole('group', { name: 'Search sources' });
  await expect(sources).toHaveCount(0);
  await input.fill('First Light');
  await expect(main.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  await expect(sources).toHaveCount(0);
  await expect(main.getByLabel('Search suggestions')).toBeVisible();
  await input.press('Enter');
  await expect(main.getByLabel('Search suggestions')).toHaveCount(0);
  await expect(sources.getByRole('button')).toHaveText(['YT Music', 'YouTube', 'Saved songs', 'People']);
  const sourceBoxes = await sources.getByRole('button').evaluateAll(buttons => buttons.map(button => {
    const { left, right, top } = button.getBoundingClientRect();
    return { left, right, top };
  }));
  expect(sourceBoxes.every(({ left, top }, index) => index === 0 || (top === sourceBoxes[0].top && left - sourceBoxes[index - 1].right >= 7))).toBe(true);
  await sources.getByRole('button', { name: 'YouTube', exact: true }).click();
  await expect(sources.getByRole('button', { name: 'YouTube', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(main.getByRole('group', { name: 'Search categories' }).getByRole('button'))
    .toHaveText(['Songs', 'Artists', 'Albums', 'Podcasts']);
  await sources.getByRole('button', { name: 'YT Music' }).click();
  await expect(main.getByRole('group', { name: 'Search categories' })).toBeVisible();
  await expect(main.getByRole('region', { name: 'Search results' }).locator('.artist-cover').first()).toBeVisible();
  const longResult = main.getByRole('group', { name: /A song with a very long title/ });
  await expect(longResult).toBeVisible();
  const resultBox = await longResult.boundingBox();
  expect(resultBox!.x + resultBox!.width).toBeLessThanOrEqual(402);
  await shot('09-search-results');
  await main.getByRole('group', { name: 'First Light by Studio 1' }).click();
  await main.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(main.getByRole('heading', { name: 'Recent searches' })).toBeVisible();
  await expect(sources).toHaveCount(0);
  await input.focus();
  await shot('10-search-recents');
  await input.fill('First Light');
  await main.locator('.catalog-card').filter({ hasText: 'Volume 1' }).click();
  await expect(main.getByRole('heading', { name: 'Volume 1' })).toBeVisible();
  await shot('11-album');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(402);
});

test('the selector persists the theme and restores Default', async ({ page }) => {
  await prepare(page, false);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Appearance', exact: true }).click();
  await page.getByRole('button', { name: 'Spotify theme' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-style', 'spotify');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-style', 'spotify');
  await page.getByRole('button', { name: 'Open profile menu' }).click();
  await page.getByRole('button', { name: 'Settings and privacy' }).click();
  await page.getByRole('button', { name: 'Appearance', exact: true }).click();
  await page.getByRole('button', { name: 'Default theme' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-style', 'classic');
  await page.reload();
  await expect(page.locator('.home-header')).toBeVisible();
  await expect(page.locator('.spotify-home')).toHaveCount(0);
});

test('the drawer follows touch and the theme fits narrow phones and desktop', async ({ page, context, browserName }, info) => {
  await page.setViewportSize({ width: 320, height: 660 });
  await page.addInitScript(() => { Object.defineProperty(navigator, 'standalone', { value: true }); });
  await prepare(page);
  const home = page.locator('#main-content-scroll');
  const drawer = page.getByRole('dialog', { name: 'Profile menu' });
  await expect(home.locator('.spotify-home')).toBeVisible();
  await expect(home.locator('.spotify-home-header')).toHaveCSS('padding-top', '71px');
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  if (browserName === 'chromium') {
    const cdp = await context.newCDPSession(page);
    const swipe = async (from: number, to: number, y: number) => {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from, y }] });
      for (const fraction of [.25, .5, .75, 1]) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from + (to - from) * fraction, y }] });
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };
    try {
      await expect(home.locator('.spotify-shortcuts button')).toHaveCount(8);
      await expect.poll(() => page.evaluate(() => document.elementFromPoint(6, 115)?.closest('#main-content-scroll')?.getAttribute('data-route-view'))).toBe('home');
      await swipe(6, 153, 115);
      await expect(drawer).toBeVisible();
      await expect.poll(() => drawer.evaluate(el => new DOMMatrix(getComputedStyle(el).transform === 'none' ? undefined : getComputedStyle(el).transform).m41)).toBeCloseTo(0);
      await swipe(200, 60, 224);
      await expect(drawer).toHaveCount(0);
    } finally {
      await cdp.detach();
    }
  }
  await page.screenshot({ path: info.outputPath('narrow-home.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 1366, height: 900 });
  const desktop = page.getByRole('navigation', { name: 'Desktop navigation' });
  await expect(desktop).toBeVisible();
  await desktop.getByRole('button', { name: 'Library', exact: true }).click();
  await expect(home.getByRole('heading', { name: 'Your Library' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(1366);
  await page.screenshot({ path: info.outputPath('desktop-library.png'), animations: 'disabled' });
});

test('Spotify recap and song playlist picker share the theme at phone widths', async ({ page }, info) => {
  const midday = new Date();
  midday.setHours(12, 0, 0, 0);
  await page.clock.setFixedTime(midday);
  await prepare(page);
  await expect(page.locator('#home-view .spotify-shortcuts button')).toHaveCount(8);
  await page.evaluate(async track => {
    const path = '/src/lib/db.ts';
    await (await import(path)).dbService.addHistory(track.id, track);
  }, fixture[0]);
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  await page.getByRole('button',{name:/Listening Recap/}).tap();await page.getByRole('button',{name:'My recap'}).tap();
  const recap = page.locator('#main-content-scroll #recap-view');
  await expect(page.getByRole('heading', { name: 'My recap' })).toBeVisible();
  const daily = recap.getByRole('region', { name: 'Daily recap' });
  await expect(daily.getByRole('heading', { name: 'Top songs' })).toBeVisible();
  await expect(daily.locator('.recap-spotlight h3')).not.toBeEmpty();
  await expect(daily.locator('.recap-poster .recap-edition-totals')).toBeVisible();
  await expect(page.locator('#main-content-scroll')).toHaveCSS('transform', 'none');
  await page.screenshot({ path: info.outputPath('listening-stats.png'), animations: 'disabled' });
  for (const width of [320, 440]) {
    await page.setViewportSize({ width, height: 874 });
    expect(await recap.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  }
  await page.setViewportSize({ width: 402, height: 874 });
  await daily.getByRole('button', { name: 'Previous day' }).tap();
  await expect(daily.getByRole('button', { name: 'Next day' })).toBeEnabled();
  await daily.getByRole('button', { name: 'Next day' }).tap();
  await expect(daily.getByRole('button', { name: 'Next day' })).toBeDisabled();

  await daily.getByRole('button', { name: new RegExp('^Play ') }).tap();
  await page.locator('#bottom-player-bar .mini-track').tap();
  await page.getByRole('dialog', { name: 'Now playing' }).getByRole('button', { name: 'Manage saved song', exact: true }).tap();
  const picker = page.getByRole('dialog', { name: 'Add to playlist' });
  const playlist = picker.getByRole('button', { name: playlistNames[0] });
  await expect(playlist).toHaveAttribute('aria-pressed', 'true');
  await expect(playlist.locator('.spotify-save-check')).toBeVisible();
  await expect(playlist.locator('small')).toHaveText('8 songs');
  await expect.poll(async () => {
    const bounds = await picker.boundingBox();
    return bounds && Math.round(bounds.y + bounds.height);
  }).toBe(874);
  await page.screenshot({ path: info.outputPath('playlist-picker.png'), animations: 'disabled' });
  await playlist.tap();
  await expect(playlist).toHaveAttribute('aria-pressed', 'false');
  await playlist.tap();
  await expect(picker).toHaveCount(0);
});

test('Spotify offline status, playlist scroll chrome, song reveal, and queue gestures', async ({ page, context, browserName }, info) => {
  await page.addInitScript(() => { Object.defineProperty(navigator, 'standalone', { value: true }); });
  await prepare(page);
  const pane = page.locator('#main-content-scroll');
  await expect(pane.locator('.spotify-shortcuts button')).toHaveCount(8);
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  await nav.getByRole('button', { name: 'Your Library' }).tap();
  await pane.getByRole('button', { name: /Slow afternoons Playlist/ }).tap();
  const header = pane.locator('.spotify-collection-nav');
  await expect(header).toBeVisible();
  const tint = await pane.evaluate(el => getComputedStyle(el).backgroundColor);
  expect(tint).not.toBe('rgba(0, 0, 0, 0)');
  expect(tint).not.toBe(await pane.locator('.page-canvas').evaluate(el => getComputedStyle(el).backgroundColor));

  // Chromium does not stretch the scroll view like iOS. Displace the canvas to
  // inspect the same exposed part of the scroll container.
  await pane.locator('.page-canvas').evaluate(el => { el.style.transform = 'translateY(96px)'; });
  await page.screenshot({ path: info.outputPath('playlist-pull-down.png'), animations: 'disabled' });
  await pane.locator('.page-canvas').evaluate(el => { el.style.removeProperty('transform'); });

  await pane.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(header).toHaveAttribute('data-collapsed', 'true');
  await expect(header).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  const blur = await header.evaluate(el => {
    const style = getComputedStyle(el, '::before');
    return { backdrop: style.backdropFilter, mask: style.maskImage };
  });
  expect(blur.backdrop).toContain('blur');
  expect(blur.mask).toMatch(/transparent|rgba\(0, 0, 0, 0\)/);
  await page.screenshot({ path: info.outputPath('playlist-collapsed.png'), animations: 'disabled' });

  await pane.evaluate(el => { el.scrollTop = 0; });
  await pane.getByLabel('Sort playlist').selectOption('custom');
  await pane.getByRole('button', { name: 'Play playlist' }).tap();
  await page.getByRole('button', { name: 'Open player for First Light' }).tap();
  const player = page.getByRole('dialog', { name: 'Now playing', exact: true });
  await player.getByRole('button', { name: 'Pause', exact: true }).tap();
  await expect(player.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  await player.getByRole('button', { name: /Open source playlist for First Light/ }).tap();
  const reveal = pane.locator('[data-playlist-reveal] .track-row');
  await expect(reveal).toBeVisible();
  const highlight = await reveal.evaluate(el => {
    const style = getComputedStyle(el, '::after');
    return { left: style.left, right: style.right, top: style.top, bottom: style.bottom, fill: style.backgroundColor, image: style.backgroundImage };
  });
  expect(highlight).toEqual({ left: '0px', right: '0px', top: '0px', bottom: '0px', fill: 'rgb(32, 53, 42)', image: 'none' });
  await page.screenshot({ path: info.outputPath('playlist-highlight.png') });
  const selectedRow = pane.getByRole('group', { name: 'First Light by Studio 1', exact: true });
  await selectedRow.press('Enter');
  await expect(selectedRow).toHaveAttribute('data-play-selection', '');
  await expect(reveal).toHaveCount(0);
  expect(await selectedRow.evaluate(el => getComputedStyle(el, '::after').backgroundColor)).toBe('rgb(48, 48, 48)');
  await expect(selectedRow).not.toHaveAttribute('data-play-selection');
  await expect(reveal).toHaveCount(0);

  await page.getByRole('button', { name: 'Open player for First Light' }).tap();
  await player.getByTitle('Queue', { exact: true }).tap();
  const queue = page.getByRole('dialog', { name: 'Play Queue' });
  await expect(queue).toHaveCSS('background-color', 'rgb(36, 36, 36)');
  await expect(queue.locator('.queue-section').first()).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(queue).toHaveCSS('transform', 'none');
  await page.screenshot({ path: info.outputPath('queue.png'), animations: 'disabled' });

  if (browserName === 'chromium') {
    const cdp = await context.newCDPSession(page);
    const start = async (x: number, y: number) => cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    const move = async (x: number, y: number) => cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
    const end = async () => cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    try {
      await page.setViewportSize({ width: 402, height: 610 });
      await start(120, 490);
      await move(120, 440);
      await move(120, 340);
      await move(120, 270);
      await end();
      await expect.poll(() => queue.locator('.queue-scroll').evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      await start(65, 365);
      await move(78, 365);
      await move(84, 365);
      await end();
      await expect(queue).toHaveCSS('transform', 'none');
      await start(65, 365);
      await move(123, 365);
      await move(174, 365);
      await expect.poll(() => queue.evaluate(el => new DOMMatrix(getComputedStyle(el).transform).m41)).toBeGreaterThan(60);
      await move(260, 365);
      await end();
      await expect(queue).toHaveCount(0);
    } finally {
      await cdp.detach();
    }
  } else {
    await queue.getByRole('button', { name: 'Close queue' }).tap();
  }

  await page.setViewportSize({ width: 402, height: 874 });
  await nav.getByRole('button', { name: 'Home', exact: true }).tap();
  await page.route('**/api/health?*', route => route.fulfill({ status: 503 }));
  await page.evaluate(async () => {
    const path = '/src/lib/serverConnection.ts';
    await (await import(path)).reconnectToServer();
  });
  const status = page.locator('.spotify-mobile-nav').getByRole('status');
  await expect(status).toHaveText('You’re offline');
  expect((await status.boundingBox())!.y).toBeGreaterThanOrEqual((await nav.boundingBox())!.y + (await nav.boundingBox())!.height - 1);
  await expect(page.locator('.home-offline-reconnect')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('offline-status.png'), animations: 'disabled' });
  await page.unroute('**/api/health?*');
  await page.evaluate(async () => {
    const path = '/src/lib/serverConnection.ts';
    await (await import(path)).reconnectToServer();
  });
  await expect(status).toBeHidden();
});

test('starting playback by tapping a song leaves the other rows visually neutral', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Uses Chromium pseudo-state emulation');
  await prepare(page);
  await page.getByRole('button', { name: 'Your Library', exact: true }).tap();
  const pane = page.locator('#main-content-scroll');
  await pane.getByRole('button', { name: /Slow afternoons Playlist/ }).tap();
  await pane.getByLabel('Sort playlist').selectOption('custom');

  const playing = pane.getByRole('group', { name: 'First Light by Studio 1', exact: true });
  const other = pane.getByRole('group', { name: 'Silent City by Studio 3', exact: true });
  await expect(other).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await playing.tap({ position: { x: 40, y: 24 } });
  await expect(playing).toHaveAttribute('data-play-selection', '');
  expect(await playing.evaluate(el => {
    const style = getComputedStyle(el, '::after');
    return { color: style.backgroundColor, duration: style.animationDuration };
  })).toEqual({ color: 'rgb(48, 48, 48)', duration: '0.4s' });
  const overlap = await playing.evaluate(el => {
    const slot = el.closest('.track-row-slot')!;
    slot.setAttribute('data-playlist-reveal', '');
    const style = getComputedStyle(el, '::after');
    const result = { color: style.backgroundColor, animation: style.animationName, duration: style.animationDuration };
    slot.removeAttribute('data-playlist-reveal');
    return result;
  });
  expect(overlap).toEqual({ color: 'rgb(48, 48, 48)', animation: 'song-play-selection', duration: '0.4s' });
  await expect(other).not.toHaveAttribute('data-play-selection');
  await expect(page.locator('.mini-play')).toHaveAttribute('aria-label', 'Pause');
  await expect(playing).toHaveAttribute('data-current', 'true');
  await expect(other).toHaveAttribute('data-current', 'false');
  const tapTransform = await playing.evaluate(el => el.style.transform);
  expect(tapTransform).toBe('');
  await expect(playing).not.toHaveAttribute('data-play-selection');
  await playing.tap({ position: { x: 40, y: 24 } });
  await expect(page.locator('.mini-play')).toHaveAttribute('aria-label', 'Play');
  await expect(playing).not.toHaveAttribute('data-play-selection');

  const session = await context.newCDPSession(page);
  try {
    await session.send('DOM.enable');
    await session.send('CSS.enable');
    await session.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    const { root } = await session.send('DOM.getDocument');
    const { nodeId } = await session.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: '#main-content-scroll .track-row[aria-label="Silent City by Studio 3"]',
    });
    await other.evaluate(el => { el.style.transition = 'none'; });
    for (const forcedPseudoClasses of [['hover'], ['hover', 'active']]) {
      await session.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses });
      await expect(other).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      expect(await other.evaluate(el => getComputedStyle(el).getPropertyValue('-webkit-tap-highlight-color'))).toBe('rgba(0, 0, 0, 0)');
    }
  } finally {
    await session.detach();
  }
});
