import { test, expect } from '@playwright/test';
test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
test.beforeEach(async ({ page }) => {
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/account/session') {
      return route.fulfill({ json: { profile: { uid: 'search-fixture' }, expiresAt: Date.now() + 86_400_000 } });
    }
    return route.fulfill({ json: { status: 'ok', unchanged: true, tracks: [], albums: [], artists: [], songs: [] } });
  });
  await page.route('**/api/ytmusic/search?**', async route => {
    const query = new URL(route.request().url()).searchParams.get('q')!;
    await new Promise(resolve => setTimeout(resolve, query === 'older' ? 900 : 500));
    await route.fulfill({ json: { songs: [{ videoId: 'abcdefghijk', title: `Result for ${query}`, artist: 'Fixture', album: 'Fixture', durationSeconds: 180 }] } }).catch(() => {});
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Search', exact: true }).click();
});
test('a delayed search survives loading-state renders and finishes once', async ({ page }) => {
  let requests = 0; page.on('request', req => { if (req.url().includes('/api/ytmusic/search?')) requests++; });
  await page.getByRole('searchbox', { name: 'Search songs' }).fill('miracle');
  await expect(page.getByText('Result for miracle', { exact: true })).toBeVisible();
  await expect(page.getByRole('status')).toHaveCount(0);
  expect(requests).toBe(1);
});
test('clearing an in-flight search keeps its late results out of the page', async ({ page }) => {
  await page.getByRole('searchbox', { name: 'Search songs' }).fill('older');
  await expect(page.getByRole('status')).toBeVisible();
  await page.getByRole('button', { name: 'Clear search', exact: true }).click();
  await expect(page.getByText('Search for your next favorite.', { exact: true })).toBeVisible();
  await page.waitForTimeout(1100);
  await expect(page.getByText('Result for older', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('status')).toHaveCount(0);
});
test('replacing a pending query shows only the newest results', async ({ page }) => {
  const input = page.getByRole('searchbox', { name: 'Search songs' });
  await input.fill('older'); await expect(page.getByRole('status')).toBeVisible();
  await input.fill('newer');
  await expect(page.getByText('Result for newer', { exact: true })).toBeVisible();
  await expect(page.getByText('Result for older', { exact: true })).toHaveCount(0);
});

test('live typing stays out of history, while submitting and opening a result saves the query', async ({ page }) => {
  const box = page.getByRole('searchbox');
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('sonora:recent-searches') || '[]'));
  await box.fill('m');
  await expect(page.getByText('Result for m', { exact: true })).toBeVisible();
  await box.fill('mo');
  await expect(page.getByText('Result for mo', { exact: true })).toBeVisible();
  expect(await stored()).toEqual([]);

  for (const term of ['Moonlight', 'Midnight', 'Jazz', 'Echo', 'Ocean', 'Summer', 'Sunset']) {
    await box.fill(term);
    await box.press('Enter');
  }
  await box.fill('sunset');
  await page.getByRole('button', { name: 'Submit search' }).click();
  await expect.poll(stored).toEqual(['sunset', 'Summer', 'Ocean', 'Echo', 'Jazz', 'Midnight', 'Moonlight']);

  await box.fill('constellation');
  await expect(page.getByText('Result for constellation', { exact: true })).toBeVisible();
  await page.getByRole('group', { name: 'Result for constellation by Fixture' }).press('Enter');
  await expect.poll(stored).toEqual(['constellation', 'sunset', 'Summer', 'Ocean', 'Echo', 'Jazz', 'Midnight', 'Moonlight']);
  await page.getByRole('button', { name: 'Clear search', exact: true }).click();
  const history = page.getByRole('region', { name: 'Search history' });
  await expect(history.getByRole('button', { name: 'Moonlight', exact: true })).toHaveCount(0);
  await history.getByRole('button', { name: 'Full history' }).click();
  await expect(history.getByRole('button', { name: 'Moonlight', exact: true })).toBeVisible();
  await history.getByRole('button', { name: 'Moonlight', exact: true }).click();
  await expect(box).toHaveValue('Moonlight');
  await expect.poll(stored).toEqual(['Moonlight', 'constellation', 'sunset', 'Summer', 'Ocean', 'Echo', 'Jazz', 'Midnight']);
  await page.reload();
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Search', exact: true }).click();
  await history.getByRole('button', { name: 'Full history' }).click();
  await expect(history.getByRole('button', { name: 'Midnight', exact: true })).toBeVisible();
  await history.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(history).toHaveCount(0);
  await expect.poll(stored).toEqual([]);
});

for (const kind of ['Artists', 'Albums'] as const) {
  test('returning to ' + kind.toLowerCase() + ' reuses fresh results and refreshes expired results', async ({ page }) => {
    const start = Date.now();
    await page.clock.setFixedTime(start);
    let requests = 0;
    let name = 'Original match';
    await page.route('**/api/ytmusic/search?**', route => {
      if (new URL(route.request().url()).searchParams.get('filter') !== kind.toLowerCase()) return route.fallback();
      requests++;
      return route.fulfill({ json: kind === 'Artists'
        ? { artists: [{ name, browseId: 'UCcatalog' }] }
        : { albums: [{ title: name, artist: 'Fixture Artist', browseId: 'MPREcatalog' }] } });
    });
    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    const leaveAndReturn = async () => {
      await nav.getByRole('button', { name: 'Home', exact: true }).click();
      await expect(nav.getByRole('button', { name: 'Home', exact: true })).toHaveAttribute('aria-current', 'page');
      await nav.getByRole('button', { name: 'Search', exact: true }).click();
    };
    await page.getByRole('searchbox').fill('Catalog match');
    await page.getByRole('button', { name: kind, exact: true }).click();
    await expect(page.getByText('Original match', { exact: true })).toBeVisible();
    expect(requests).toBe(1);

    await leaveAndReturn();
    await expect(page.getByText('Original match', { exact: true })).toBeVisible();
    expect(requests).toBe(1);

    name = 'Updated match';
    await page.clock.setFixedTime(start + 6 * 60_000);
    await leaveAndReturn();
    await expect(page.getByText('Updated match', { exact: true })).toBeVisible();
    await expect(page.getByText('Original match', { exact: true })).toHaveCount(0);
    expect(requests).toBe(2);
  });
}

test('Spotify search shows the artist while the album provider is still responding', async ({ page }) => {
  await page.evaluate(async () => {
    const path = '/src/lib/appearance.ts';
    (await import(path)).chooseTheme('spotify');
  });
  let releaseAlbum!: () => void;
  const albumGate = new Promise<void>(resolve => { releaseAlbum = resolve; });
  await page.route('**/api/ytmusic/search?**', async route => {
    const filter = new URL(route.request().url()).searchParams.get('filter');
    if (filter === 'artists') return route.fulfill({ json: { artists: [{ name: 'Artist ready first', browseId: 'UCearly' }] } });
    if (filter !== 'albums') return route.fallback();
    await albumGate;
    return route.fulfill({ json: { albums: [{ title: 'Album ready second', artist: 'Artist ready first', browseId: 'MPRElate' }] } });
  });
  const results = page.getByRole('region', { name: 'Search results' });
  try {
    await page.getByRole('searchbox').fill('two providers');
    await expect(results.getByText('Artist ready first', { exact: true })).toBeVisible();
    await expect(results.getByText('Album ready second', { exact: true })).toHaveCount(0);
  } finally {
    releaseAlbum();
  }
  await expect(results.getByText('Album ready second', { exact: true })).toBeVisible();
});

test('Spotify search keeps fresh matches and drops expired matches while refreshing', async ({ page }) => {
  const start = Date.now();
  await page.clock.setFixedTime(start);
  await page.evaluate(async () => {
    const path = '/src/lib/appearance.ts';
    (await import(path)).chooseTheme('spotify');
  });
  let requests = 0;
  let refreshing = false;
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/ytmusic/search?**', async route => {
    const filter = new URL(route.request().url()).searchParams.get('filter');
    if (filter !== 'artists' && filter !== 'albums') return route.fallback();
    requests++;
    const name = refreshing ? 'Current' : 'Original';
    if (refreshing) await hold;
    return route.fulfill({ json: filter === 'artists'
      ? { artists: [{ name: name + ' artist', browseId: 'UCmixed' }] }
      : { albums: [{ title: name + ' album', browseId: 'MPREmixed', artist: 'Fixture' }] } });
  });
  const results = page.getByRole('region', { name: 'Search results' });
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  const leaveAndReturn = async () => {
    await nav.getByRole('button', { name: 'Home', exact: true }).click();
    await expect(nav.getByRole('button', { name: 'Home', exact: true })).toHaveAttribute('aria-current', 'page');
    await nav.getByRole('button', { name: 'Search', exact: true }).click();
  };
  try {
    await page.getByRole('searchbox').fill('mixed freshness');
    await expect(results.getByText('Original artist', { exact: true })).toBeVisible();
    await expect(results.getByText('Original album', { exact: true })).toBeVisible();
    expect(requests).toBe(2);

    await leaveAndReturn();
    await expect(results.getByText('Original artist', { exact: true })).toBeVisible();
    // Give the existing search debounce a chance to issue a duplicate lookup.
    await page.waitForTimeout(500);
    expect(requests).toBe(2);

    refreshing = true;
    await page.clock.setFixedTime(start + 6 * 60_000);
    await leaveAndReturn();
    await expect.poll(() => requests).toBe(4);
    await expect(results.getByText('Original artist', { exact: true })).toHaveCount(0);
    await expect(results.getByText('Original album', { exact: true })).toHaveCount(0);
  } finally {
    release();
  }
  await expect(results.getByText('Current artist', { exact: true })).toBeVisible();
  await expect(results.getByText('Current album', { exact: true })).toBeVisible();
});
