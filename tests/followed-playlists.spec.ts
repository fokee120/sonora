import { test, expect, type Page } from '@playwright/test';

test.use({ viewport: { width: 402, height: 874 }, serviceWorkers: 'block' });

const first = { id: 'ytm:abcdefghijk', source: 'ytmusic', sourceId: 'abcdefghijk', title: 'Opening track', artist: 'Riley', duration: 180 };
const second = { ...first, id: 'ytm:mnopqrstuvw', sourceId: 'mnopqrstuvw', title: 'New track' };

async function fixture(page: Page, spotify: boolean, artworkUrl?: string) {
  await page.addInitScript(spotify => {
    if (spotify) localStorage.setItem('sonora:appearance:v1', JSON.stringify({ preset: 'default', style: 'spotify' }));
  }, spotify);
  const source = { available: true, name: 'Riley', title: 'Night drive', tracks: [first] };
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/account/session') return route.fulfill({
      json: { profile: { uid: 'me', displayName: 'My name' }, expiresAt: Date.now() + 86400000 }
    });
    if (url.pathname === '/api/account/profile/riley') {
      if (!source.available && url.searchParams.has('playlist')) return route.fulfill({ status: 404 });
      return route.fulfill({ json: {
        id: 'riley', name: source.name, picture: '', followers: 0, following: 0,
        playlists: [{ id: 'mix', title: source.title, artworkUrl, trackCount: source.tracks.length, tracks: source.tracks }],
        history: null, recap: null,
      } });
    }
    if (url.pathname === '/api/account/library') return route.fulfill({ json: { unchanged: true, revision: 1 } });
    return route.fulfill({ json: { status: 'ok', tracks: [], songs: [], albums: [], artists: [] } });
  });
  await page.goto('/?profile=riley');
  await expect(page.locator('.profile-design h1')).toHaveText('Riley');
  return source;
}

const storage = (page: Page) => page.evaluate(async () => {
  const path = '/src/lib/db.ts';
  return (await import(path)).dbService.getAllPlaylists();
});

test('the Spotify theme saves a linked playlist, syncs the owner’s changes and makes independent copies', async ({ page }) => {
  const source = await fixture(page, true);
  await page.evaluate(async () => {
    const path = '/src/lib/db.ts';
    await (await import(path)).dbService.savePlaylist({ id: 'personal', title: 'My mix', trackIds: [], createdAt: 1, updatedAt: 1 });
  });
  await page.reload();
  await page.locator('.profile-playlist-open').filter({ hasText: 'Night drive' }).click();
  await page.getByRole('button', { name: 'Add to library', exact: true }).click();
  const inLibrary = page.getByRole('button', { name: 'In your library' });
  await expect(inLibrary).toBeVisible();
  await inLibrary.click();
  const detail = page.locator('#playlist-detail-view');
  await expect(detail.getByRole('heading', { name: 'Night drive' })).toBeVisible();
  await expect(detail.locator('.spotify-collection-byline').getByRole('button', { name: 'Riley', exact: true })).toBeVisible();
  await expect(detail.getByRole('button', { name: /^(Edit|Name & details|Change playlist cover)$/ })).toHaveCount(0);
  await expect(detail.getByLabel('Sort playlist')).toHaveCount(0);
  await expect(detail).not.toContainText('Saved from');
  const add = detail.getByRole('button', { name: 'Add to a playlist', exact: true });
  await add.click();
  const copySheet = page.getByRole('dialog', { name: 'Add to a playlist', exact: true });
  await expect(copySheet.getByRole('button', { name: 'Add songs to Night drive' })).toHaveCount(0);
  await copySheet.getByRole('button', { name: 'Add songs to My mix' }).click();
  await expect(copySheet).toHaveCount(0);
  await add.click();
  await copySheet.getByRole('button', { name: 'Create a copy', exact: true }).click();
  await expect(detail.getByRole('heading', { name: 'Night drive (copy)', exact: true })).toBeVisible();
  await expect(detail.getByRole('button', { name: 'Name & details' })).toBeVisible();

  source.name = 'Riley Updated';
  source.title = 'Night drive updated';
  source.tracks = [second];
  await expect.poll(async () => {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    return (await storage(page)).find((playlist: any) => playlist.savedFrom)?.trackIds;
  }).toEqual([second.id]);
  const playlists = await storage(page);
  expect(playlists.filter((playlist: any) => playlist.savedFrom)).toHaveLength(1);
  expect(playlists.find((playlist: any) => playlist.id === 'personal')?.trackIds).toEqual([first.id]);
  expect(playlists.find((playlist: any) => playlist.title === 'Night drive (copy)')?.trackIds).toEqual([first.id]);

  await detail.getByRole('button', { name: 'Back', exact: true }).click();
  const item = page.locator('.playlist-library-open').filter({ hasText: 'Night drive updated' });
  await expect(item).toContainText('Riley Updated');
  await item.click();
  await expect(detail).toContainText('New track');
  await expect(detail).not.toContainText('Opening track');

  source.available = false;
  await expect.poll(async () => {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    return (await storage(page)).find((playlist: any) => playlist.savedFrom)?.savedFrom.unavailable;
  }).toBe(true);
  await expect(detail.getByRole('heading', { name: 'This playlist is unavailable' })).toBeVisible();
  await expect(detail.getByRole('button', { name: 'Add to a playlist', exact: true })).toBeDisabled();
});

test('an older saved playlist keeps its library identity and refreshes from the source', async ({ page }) => {
  await fixture(page, false);
  await page.evaluate(async track => {
    const path = '/src/lib/db.ts';
    const { dbService } = await import(path);
    await dbService.saveTracks([track]);
    await dbService.savePlaylist({ id: 'legacy', title: 'Old name', description: 'Saved from Riley',
      trackIds: [track.id], savedFrom: { profileId: 'riley', playlistId: 'mix' }, createdAt: 1, updatedAt: 1 });
  }, second);
  await page.reload();
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Library', exact: true }).click();
  const item = page.locator('[data-playlist-id="legacy"] .playlist-library-open');
  await expect(item).toContainText('Riley');
  await item.click();
  const detail = page.locator('#playlist-detail-view');
  await expect(detail.getByRole('heading', { name: 'Night drive' })).toBeVisible();
  await expect(detail).toContainText('Opening track');
  await expect(detail).not.toContainText('New track');
  await expect(detail.getByRole('button', { name: 'Add songs', exact: true })).toHaveCount(0);
  await expect(detail.getByRole('button', { name: 'Add to a playlist', exact: true })).toBeVisible();
});

test('a followed playlist cover fills the Spotify frame and survives a reload from local storage', async ({ page }) => {
  const cover = '/qa-followed-cover.svg';
  let downloads = 0;
  await page.route('**' + cover, route => {
    downloads++;
    return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="forestgreen"/></svg>' });
  });
  await fixture(page, true, cover);
  await page.locator('.profile-playlist-open').filter({ hasText: 'Night drive' }).click();
  await page.getByRole('button', { name: 'Add to library', exact: true }).click();
  await page.getByRole('button', { name: 'In your library' }).click();
  const detail = page.locator('#playlist-detail-view');
  const frame = detail.locator('.spotify-collection-art');
  const image = frame.locator('img');
  await expect(image).toHaveAttribute('src', /^blob:/);
  await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(64);
  expect((await image.boundingBox())!.width).toBeGreaterThanOrEqual((await frame.boundingBox())!.width - 1);
  const saved = (await storage(page)).find((playlist: any) => playlist.savedFrom);
  expect(saved.artworkUrl).toBe(cover);
  expect(downloads).toBe(1);

  await page.route('**' + cover, route => { downloads++; return route.abort(); });
  await page.reload();
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  await nav.getByRole('button', { name: /Library/ }).click();
  const item = page.locator('[data-playlist-id="' + saved.id + '"] .playlist-library-open');
  await expect(item.locator('img')).toHaveAttribute('src', /^blob:/);
  await item.click();
  await expect(image).toHaveAttribute('src', /^blob:/);
  await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(64);
  expect(downloads).toBe(1);
});
