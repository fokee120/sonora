import { expect, test, type Page } from '@playwright/test';
import type { Playlist, Track } from '../src/types/index.js';
import type { ImportedTrack } from '../src/lib/playlistImport.js';

test.use({ viewport: { width: 393, height: 852 }, hasTouch: true, serviceWorkers: 'block' });

const spotifyId = 'FixtureSpotifyList';
const playlistId = 'spotify-updates';
const oldTrack: Track = {
  id: 'ytm:12345678901', title: 'Original song', artist: 'Fixture Artist', source: 'ytmusic',
  sourceId: '12345678901', cloudKey: 'ytmusic://12345678901', album: '', duration: 3_600,
};
const localTrack: Track = {
  ...oldTrack, id: 'ytm:12345678902', sourceId: '12345678902', cloudKey: 'ytmusic://12345678902',
  title: 'Local Song', duration: 3_900,
};
const unknown = { title: 'Previously unmatched', artist: 'Fixture Artist' };
const dismissed = { title: 'Dismissed song', artist: 'Fixture Artist' };
const removed = { title: 'Removed locally', artist: 'Fixture Artist' };
const newSong = { title: 'New song', artist: 'Fixture Artist' };

async function openPlaylist(page: Page, linked: boolean) {
  await page.route('**/api/**', route => route.fulfill({
    json: new URL(route.request().url()).pathname === '/api/account/session'
      ? { profile: { uid: 'spotify-update-fixture' }, expiresAt: Date.now() + 86_400_000 }
      : { status: 'ok', unchanged: true, tracks: [], songs: [], albums: [], artists: [] },
  }));
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  const playlist: Playlist = {
    id: playlistId, title: 'My Sonora title', description: 'My own notes',
    artworkUrl: '/themes/aero/meadow.webp',
    trackIds: [oldTrack.id, localTrack.id], createdAt: 1, updatedAt: 2, pinnedAt: 3, keepDownloaded: false,
    playback: { sort: 'custom', shuffle: true }, customOrder: [localTrack.id, oldTrack.id],
    ...(linked ? { source: { type: 'spotify', id: spotifyId, syncedAt: 5 } } : {}),
  };
  await page.evaluate(async ({ playlist, tracks, linked, spotifyId, unknown, dismissed, removed }) => {
    const path = '/src/lib/db.ts';
    const { dbService, getDB } = await import(path);
    await dbService.saveTracks(tracks);
    await dbService.savePlaylist(playlist);
    await (await getDB()).put('downloads', {
      trackId: tracks[0].id, status: 'completed', progress: 100, downloadedAt: 1, bytesDownloaded: 4, totalBytes: 4,
    });
    if (linked) {
      await dbService.setSetting('playlist_import_jobs', [{
        playlistId: playlist.id, cursor: 4, status: 'done', missing: 1, missingEntries: [unknown],
        playlist: { source: 'spotify', sourceId: spotifyId, title: 'Spotify name', tracks: [tracks[0], unknown, dismissed, removed] },
      }]);
    }
  }, { playlist, tracks: [oldTrack, localTrack], linked, spotifyId, unknown, dismissed, removed });
  await page.reload();
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Library' }).tap();
  await page.locator('#library-view').getByText(playlist.title, { exact: true }).tap();
  await expect(page.getByRole('heading', { name: playlist.title })).toBeVisible();
  await expect(page.getByText('2 songs · 2 hr 5 min')).toBeVisible();
}

function readPlaylist(page: Page) {
  return page.evaluate(async ({ playlistId, trackId }) => {
    const path = '/src/lib/db.ts';
    const { dbService, getDB } = await import(path);
    const job = (await dbService.getSetting('playlist_import_jobs', [])).find(item => item.playlistId === playlistId);
    const playlist = await dbService.getPlaylist(playlistId);
    return {
      playlist, track: await dbService.getTrack(trackId), download: await (await getDB()).get('downloads', trackId),
      missing: job?.missingEntries.map(({ title }) => title), status: job?.status,
    };
  }, { playlistId, trackId: oldTrack.id });
}

async function mockSpotify(page: Page, getSnapshot: () => ImportedTrack[] | null, queries: string[]) {
  await page.route('**/api/import/spotify', route => {
    expect(route.request().postDataJSON()).toEqual({ id: spotifyId });
    const tracks = getSnapshot();
    return tracks ? route.fulfill({ json: { title: 'Spotify has a different title', tracks } })
      : route.fulfill({ status: 502, json: { details: 'Spotify is temporarily unavailable.' } });
  });
  await page.route('**/api/ytmusic/search?*', route => {
    const query = new URL(route.request().url()).searchParams.get('q') || '';
    queries.push(query);
    return route.fulfill({ json: { songs: query === 'New song Fixture Artist' ? [{
      videoId: '12345678903', title: 'New song', artist: 'Fixture Artist', durationSeconds: 180,
    }] : [] } });
  });
}

test('updates a legacy Spotify playlist with only new songs and never brings unmatched songs back', async ({ page }, testInfo) => {
  await openPlaylist(page, true);
  const queries: string[] = [];
  let snapshot = [dismissed, unknown, removed, { title: 'LOCAL SONG!', artist: 'Fixture Artist' }, newSong, newSong];
  await mockSpotify(page, () => snapshot, queries);
  await expect(page.getByText('No matches found. Try another search.')).toBeVisible();
  queries.length = 0;
  const header = page.locator('.playlist-detail-hero');
  const toolbar = header.getByRole('group', { name: 'Playlist actions' });
  const update = toolbar.getByRole('button', { name: 'Update Playlist', exact: true });
  const add = toolbar.getByRole('button', { name: 'Add songs', exact: true });
  expect(await update.evaluate((button, addButton) => button.previousElementSibling === addButton, await add.elementHandle())).toBe(true);
  await expect(update).toHaveText('');
  const cover = header.getByRole('button', { name: 'Change playlist cover' });
  const coverBox = (await cover.boundingBox())!;
  const titleBox = (await header.getByRole('heading').boundingBox())!;
  expect(coverBox.width).toBeGreaterThan(230);
  expect(titleBox.y).toBeGreaterThan(coverBox.y + coverBox.height);
  await header.screenshot({ path: testInfo.outputPath('playlist-header-mobile.png') });

  await update.tap();
  await expect(page.getByText('Added 1 song from Spotify.')).toBeVisible();
  await expect(page.getByText('3 songs · 2 hr 8 min')).toBeVisible();
  expect(queries).toEqual(['New song Fixture Artist']);
  const first = await readPlaylist(page);
  expect(first.status).toBe('done');
  expect(first.missing).toEqual([unknown.title]);
  expect(first.track).toEqual(oldTrack);
  expect(first.download).toMatchObject({ status: 'completed' });
  expect(first.playlist).toMatchObject({
    title: 'My Sonora title', description: 'My own notes', pinnedAt: 3, keepDownloaded: false,
    playback: { sort: 'custom', shuffle: true }, customOrder: [localTrack.id, oldTrack.id],
    trackIds: [oldTrack.id, localTrack.id, 'ytm:12345678903'],
  });

  snapshot = [newSong, removed, dismissed, unknown];
  await page.getByRole('button', { name: 'Update Playlist', exact: true }).tap();
  await expect(page.getByText('No new songs found on Spotify.')).toBeVisible();
  expect(queries).toEqual(['New song Fixture Artist']);
  expect((await readPlaylist(page)).playlist.trackIds).toEqual(first.playlist.trackIds);
  await expect(page.getByText('No new songs found on Spotify.')).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 820 });
  await expect(header.getByRole('heading')).toBeVisible();
  await header.screenshot({ path: testInfo.outputPath('playlist-header-desktop.png') });
});

test('links an existing Sonora playlist and keeps it unlinked if Spotify fails', async ({ page }) => {
  await openPlaylist(page, false);
  const queries: string[] = [];
  let snapshot: ImportedTrack[] | null = null;
  await mockSpotify(page, () => snapshot, queries);
  await page.getByRole('button', { name: 'Link Spotify playlist', exact: true }).tap();
  const dialog = page.getByRole('dialog', { name: 'Link Spotify playlist' });
  await dialog.getByRole('textbox', { name: 'Spotify playlist link' }).fill('https://open.spotify.com/playlist/' + spotifyId);
  const submit = dialog.getByRole('button', { name: 'Link and update' });
  await submit.tap();
  await expect(dialog.getByRole('alert')).toHaveText('Spotify is temporarily unavailable.');
  expect((await readPlaylist(page)).playlist.source).toBeUndefined();

  snapshot = [oldTrack, newSong];
  await submit.tap();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Update Playlist', exact: true })).toBeEnabled();
  await expect(page.getByText('Added 1 song from Spotify.')).toBeVisible();
  expect(queries).toEqual(['New song Fixture Artist']);
  expect((await readPlaylist(page)).playlist.trackIds).toEqual([oldTrack.id, localTrack.id, 'ytm:12345678903']);
  await expect(page.getByText('Added 1 song from Spotify.')).toHaveCount(0);
});
