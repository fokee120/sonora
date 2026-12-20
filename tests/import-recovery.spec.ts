import { expect, test, type Page } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

async function seedPlaylists(page: Page) {
  await page.route('**/api/**', route => route.fulfill({
    json: new URL(route.request().url()).pathname === '/api/account/session'
      ? { profile: { uid: 'import-recovery-fixture' }, expiresAt: Date.now() + 86_400_000 }
      : { status: 'ok', unchanged: true, tracks: [], songs: [], albums: [], artists: [] },
  }));
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'New playlist' }).first()).toBeVisible();
  await page.evaluate(async () => {
    const path = '/src/lib/db.ts';
    const { dbService } = await import(path);
    for (const id of ['first', 'second']) {
      await dbService.savePlaylist({ id, title: id, trackIds: [], createdAt: 1, updatedAt: 1 });
    }
  });
}

function readJobs(page: Page) {
  return page.evaluate(async () => {
    const path = '/src/lib/db.ts';
    const { dbService } = await import(path);
    const jobs = await dbService.getSetting('playlist_import_jobs', []);
    return Object.fromEntries(jobs.map(({ playlistId, status, cursor }) => [playlistId, { status, cursor }]));
  });
}

test('simultaneous imports keep both jobs and finish without a scheduled wake-up', async ({ page }) => {
  await seedPlaylists(page);
  await page.evaluate(async () => {
    const path = '/src/lib/importJobs.ts';
    const { startImport } = await import(path);
    await Promise.all(['first', 'second'].map((id, index) => startImport(id, {
      source: 'file', sourceId: id, title: id,
      tracks: [{ title: id, artist: 'Artist', videoId: String(index).padStart(11, '0') }],
    })));
  });
  await expect.poll(() => readJobs(page)).toEqual({
    first: { status: 'done', cursor: 1 }, second: { status: 'done', cursor: 1 },
  });
});

test('a retry requested during an active batch resumes without waiting for the minute timer', async ({ page }) => {
  await seedPlaylists(page);
  let releaseFirst!: () => void;
  const firstResponse = new Promise<void>(resolve => { releaseFirst = resolve; });
  await page.route('**/api/ytmusic/search?*', async route => {
    if (new URL(route.request().url()).searchParams.get('q') === 'First song Artist') {
      await firstResponse;
      await route.fulfill({ json: { songs: [{ videoId: 'abcdefghijk', title: 'First song', artist: 'Artist' }] } });
    } else {
      await route.fallback();
    }
  });
  const request = page.waitForRequest(url => url.url().includes('q=First+song+Artist'));
  await page.evaluate(async () => {
    const dbPath = '/src/lib/db.ts';
    const jobsPath = '/src/lib/importJobs.ts';
    const { dbService } = await import(dbPath);
    const { startImport } = await import(jobsPath);
    await dbService.setSetting('playlist_import_jobs', [{
      playlistId: 'second', status: 'failed', cursor: 1, missing: 0, error: 'Connection failed',
      playlist: {
        source: 'file', sourceId: 'second', title: 'second',
        tracks: [
          { title: 'Already processed', artist: 'Artist', videoId: '12345678901' },
          { title: 'Retry song', artist: 'Artist', videoId: '12345678902' },
        ],
      },
    }]);
    await startImport('first', {
      source: 'file', sourceId: 'first', title: 'first', tracks: [{ title: 'First song', artist: 'Artist' }],
    });
  });
  try {
    await request;
    await page.evaluate(async () => {
      const path = '/src/lib/importJobs.ts';
      await (await import(path)).retryImport('second');
    });
  } finally {
    releaseFirst();
  }
  await expect.poll(() => readJobs(page)).toEqual({
    first: { status: 'done', cursor: 1 }, second: { status: 'done', cursor: 2 },
  });
  expect(await page.evaluate(async () => {
    const path = '/src/lib/db.ts';
    return (await (await import(path)).dbService.getPlaylist('second')).trackIds;
  })).toEqual(['ytm:12345678902']);
});

test('an import checkpoint preserves a dismissal made during catalog lookup', async ({ page }) => {
  await seedPlaylists(page);
  let releaseSearch!: () => void;
  const pendingSearch = new Promise<void>(resolve => { releaseSearch = resolve; });
  await page.route('**/api/ytmusic/search?*', async route => {
    if (new URL(route.request().url()).searchParams.get('q') !== 'Pending song Artist') return route.fallback();
    await pendingSearch;
    await route.fulfill({ json: { songs: [] } });
  });
  const request = page.waitForRequest(candidate => candidate.url().includes('q=Pending+song+Artist'));
  await page.evaluate(async () => {
    const path = '/src/lib/importJobs.ts';
    const { startImport } = await import(path);
    await startImport('first', {
      source: 'file', sourceId: 'first', title: 'first',
      tracks: [
        { title: 'Dismissed song', artist: 'Artist' },
        ...Array.from({ length: 39 }, (_, index) => ({
          title: 'Song ' + index, artist: 'Artist', videoId: String(index).padStart(11, '0'),
        })),
        { title: 'Pending song', artist: 'Artist' },
      ],
    });
  });
  try {
    await request;
    await page.evaluate(async () => {
      const path = '/src/lib/importJobs.ts';
      await (await import(path)).dismissMissing('first', { title: 'Dismissed song', artist: 'Artist' });
    });
  } finally {
    releaseSearch();
  }
  await expect.poll(() => readJobs(page)).toEqual({ first: { status: 'done', cursor: 41 } });
  expect(await page.evaluate(async () => {
    const path = '/src/lib/db.ts';
    const { dbService } = await import(path);
    const [job] = await dbService.getSetting('playlist_import_jobs', []);
    return job.missingEntries.map(({ title }) => title);
  })).toEqual(['Pending song']);
});
