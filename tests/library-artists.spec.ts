import { expect, test, type Page } from '@playwright/test';
import { wave } from './fixtures/bridge-media';

test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

async function mockLibrary(page: Page) {
  const state = { day: 1, albumRequests: 0 };
  const artist = { browseId: 'UClibraryfixture', name: 'Mara Vale', artworkUrl: '/icon.svg' };
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/account/session') return route.fulfill({
      json: { profile: { uid: 'artist-library-fixture' }, expiresAt: Date.now() + 86_400_000 * 365 },
    });
    if (url.pathname === '/api/ytmusic/search') return route.fulfill({ json: {
      artists: url.searchParams.get('filter') === 'artists' ? [artist] : [], songs: [], albums: [],
    } });
    if (url.pathname === '/api/ytmusic/browse/UClibraryfixture') {
      const title = 'New release ' + state.day;
      return route.fulfill({ json: {
        browseId: artist.browseId, kind: 'artist', title: artist.name, artist: artist.name, artworkUrl: artist.artworkUrl,
        albums: [{ browseId: 'MPREartistlibrary' + state.day, title, artist: artist.name, artworkUrl: '/icon.svg' }],
        songs: [{ videoId: 'existing001', title: 'A familiar song', artist: artist.name, artistId: artist.browseId,
          durationSeconds: 30 }],
      } });
    }
    if (url.pathname.startsWith('/api/ytmusic/browse/MPREartistlibrary')) {
      state.albumRequests++;
      return route.fulfill({ json: {
        browseId: url.pathname.split('/').at(-1), kind: 'album', title: 'New release ' + state.day, artist: artist.name, albums: [],
        songs: [{ videoId: 'newartist0' + state.day, title: 'Deep cut ' + state.day,
          artist: artist.name, artistId: artist.browseId, durationSeconds: 25 }],
      } });
    }
    return route.fulfill({ json: { status: 'ok', unchanged: true, songs: [], tracks: [], albums: [], artists: [] } });
  });
  return state;
}

async function openLibrary(page: Page) {
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Library', exact: true }).click();
}

test('follow an artist, discover their releases, and keep the mix fixed until tomorrow', async ({ page }, testInfo) => {
  const state = await mockLibrary(page);
  const today = new Date(2026, 11, 19, 12, 0);
  await page.clock.setFixedTime(today);
  await page.goto('/');
  await openLibrary(page);
  const tabs = page.getByRole('tablist', {name:'Library categories'});
  await expect(tabs.getByRole('tab',{name:'Downloaded'})).toHaveCount(0);
  await tabs.getByRole('tab',{name:'Artists',exact:true}).click();
  await page.getByRole('button',{name:'Find artists'}).click();
  await page.locator('#search-input').fill('Mara Vale');
  const artistResult = page.locator('#search-view .artist-grid .catalog-card');
  await expect(artistResult).toHaveText(/Mara Vale/);
  await artistResult.click();
  await page.getByRole('button',{name:'Follow Mara Vale'}).click();
  await expect(page.getByRole('button',{name:'Unfollow Mara Vale'})).toHaveAttribute('aria-pressed','true');
  await openLibrary(page);
  await tabs.getByRole('tab',{name:'Artists',exact:true}).click();
  const following = page.getByRole('region',{name:'Following',exact:true});
  await expect(following.getByRole('button',{name:'Mara Vale'})).toBeVisible();
  const albums = page.getByRole('region',{name:'Suggested albums'});
  const songs = page.getByRole('region',{name:'Suggested songs'});
  await expect(albums.getByRole('button',{name:/New release 1/})).toBeVisible();
  await expect(songs.getByRole('group',{name:'Deep cut 1 by Mara Vale'})).toBeVisible();
  const initial = state.albumRequests;
  await page.screenshot({path:testInfo.outputPath('artists-phone.png')});

  await expect(following.getByRole('button',{name:'See all'})).toHaveCount(0);
  await following.getByRole('button',{name:'Mara Vale',exact:true}).click();
  await page.getByRole('button',{name:'Back to Library'}).click();
  await expect(tabs.getByRole('tab',{name:'Artists',exact:true})).toHaveAttribute('aria-selected','true');

  state.day = 2;
  await page.reload();
  await openLibrary(page);
  await tabs.getByRole('tab',{name:'Artists',exact:true}).click();
  await expect(albums.getByRole('button',{name:/New release 1/})).toBeVisible();
  expect(state.albumRequests).toBe(initial);

  await page.clock.setFixedTime(new Date(today.getTime() + 86_400_000));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(albums.getByRole('button',{name:/New release 2/})).toBeVisible();
  await expect(songs.getByRole('group',{name:'Deep cut 2 by Mara Vale'})).toBeVisible();
  expect(state.albumRequests).toBe(initial + 1);
  await following.getByRole('button',{name:'Mara Vale',exact:true}).click();
  await page.getByRole('button',{name:'Unfollow Mara Vale'}).click();
  await page.getByRole('button',{name:'Back to Library'}).click();
  await expect(page.getByRole('heading',{name:'Keep up with your favorite artists'})).toBeVisible();
});

test('artist shelves adapt to available space, keep manual rotation, and use catalog portraits', async ({ page }) => {
  await mockLibrary(page);
  const portraitUrl = '/icon.svg?artist=celia';
  let portraitRequests = 0;
  await page.route('**/api/ytmusic/search?**', route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('q') !== 'Celia Ford' || url.searchParams.get('filter') !== 'artists') return route.fallback();
    return route.fulfill({json:{artists:[{browseId:'UCportraitfixture',name:'Celia Ford'}],songs:[],albums:[]}});
  });
  await page.route('**/api/ytmusic/browse/UCportraitfixture', route => {
    portraitRequests++;
    return route.fulfill({json:{browseId:'UCportraitfixture',kind:'artist',title:'Celia Ford',artist:'Celia Ford',
      artworkUrl:portraitUrl,songs:[],albums:[]}});
  });
  await page.goto('/');
  await expect(page.getByRole('navigation',{name:'Main navigation'})).toBeVisible();
  await page.evaluate(async () => {
    const dbPath = '/src/lib/db.ts';
    const discoveryPath = '/src/lib/artistDiscovery.ts';
    const db = (await import(dbPath)).dbService;
    const {discoveryDay, followingSignature, saveArtistMix} = await import(discoveryPath);
    const following = Array.from({length:5}, (_, i) => ({
      id:'catalog:UCseed'+i, name:'Followed artist '+(i+1), trackCount:0, albumCount:0,
    }));
    for (const artist of following) await db.setArtistFollowing(artist, true);
    const artistId = following[0].id;
    const artist = following[0].name;
    const songs = Array.from({length:9}, (_, i) => ({
      artistId, item:{ id:'ytm:fixture000'+i, sourceId:'fixture000'+i, source:'ytmusic',
        title:'Suggested song '+(i+1), artist, album:'Fixture', duration:35 },
    }));
    await saveArtistMix('artist-library-fixture', {
      day:discoveryDay(), following:followingSignature(following), songs,
      albums:Array.from({length:8}, (_, i) => ({artistId, item:{browseId:'MPREseed'+i,title:'Suggested album '+(i+1),artist}})),
    });
    const heard = {id:'ytm:fixtureheard',source:'ytmusic',title:'Heard before',artist:'Celia Ford',album:'Fixture',duration:35,artworkUrl:'/icon.svg?cover'};
    await db.addHistory(heard.id, heard);
  });
  await page.reload();
  await openLibrary(page);
  await page.getByRole('tab',{name:'Artists',exact:true}).click();
  const following = page.getByRole('region',{name:'Following',exact:true});
  const followingAll = following.getByRole('button',{name:'See all'});
  await expect(followingAll).toBeVisible();
  await page.setViewportSize({width:1440,height:900});
  await expect(followingAll).toHaveCount(0);
  await page.setViewportSize({width:390,height:844});
  await followingAll.click();
  await expect(page.locator('#following-artists-view .artist-portrait')).toHaveCount(5);
  await page.getByRole('button',{name:'Back to Library'}).click();

  const albumShelf = page.getByRole('region',{name:'Suggested albums'});
  await expect(albumShelf.locator('.catalog-card')).toHaveCount(5);
  await albumShelf.getByRole('button',{name:'See all'}).click();
  await expect(page.getByRole('heading',{name:'Suggested albums',level:1})).toBeVisible();
  await expect(page.locator('.page-stack:visible .catalog-card')).toHaveCount(8);
  await page.getByRole('button',{name:'Back to Library'}).click();

  const songShelf = page.getByRole('region',{name:'Suggested songs'});
  const rows = songShelf.getByRole('group');
  await expect(rows).toHaveCount(6);
  await expect(rows.first()).toHaveAccessibleName('Suggested song 1 by Followed artist 1');
  await songShelf.getByRole('button',{name:'Rotate suggested songs'}).click();
  await expect(rows.first()).toHaveAccessibleName('Suggested song 7 by Followed artist 1');
  const portrait = page.getByRole('region',{name:'From your listening'}).getByRole('button',{name:'Celia Ford'}).locator('img');
  await portrait.scrollIntoViewIfNeeded();
  await expect(portrait).toBeVisible();
  await expect.poll(() => portrait.evaluate(image => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0)).toBe(true);
  expect(portraitRequests).toBeGreaterThan(0);
  await expect(portrait).toHaveAttribute('src',/^(?:blob:|\/icon\.svg\?artist=celia$)/);
  await page.reload();
  await openLibrary(page);
  await page.getByRole('tab',{name:'Artists',exact:true}).click();
  await expect(rows.first()).toHaveAccessibleName('Suggested song 7 by Followed artist 1');
  await songShelf.getByRole('button',{name:'Rotate suggested songs'}).click();
  await expect(rows.first()).toHaveAccessibleName('Suggested song 1 by Followed artist 1');
});

test('offline Songs puts downloaded music first and prevents playing unavailable songs', async ({ page, context }) => {
  await mockLibrary(page);
  await page.goto('/');
  await expect(page.getByRole('navigation',{name:'Main navigation'})).toBeVisible();
  await page.evaluate(async bytes => {
    const dbPath = '/src/lib/db.ts';
    const db = (await import(dbPath)).dbService;
    const track = (id: string, title: string) => ({ id: 'ytm:'+id, sourceId:id, cloudKey:'ytmusic://'+id,
      source:'ytmusic', title, artist:'Mara Vale', album:'Fixture', duration:4 });
    const downloaded = track('zzzzzzzzzzz','Downloaded favorite');
    await db.saveTracks([track('aaaaaaaaaaa','Online only'), downloaded]);
    const blob = new Blob([new Uint8Array(bytes)],{type:'audio/wav'});
    await db.saveAudioBlob(downloaded.id,blob,'audio/wav');
    await db.saveDownloadState({trackId:downloaded.id,status:'completed',progress:100,bytesDownloaded:blob.size,totalBytes:blob.size});
  }, [...wave(4)]);
  await page.reload();
  await openLibrary(page);
  await page.getByRole('tab',{name:'Songs',exact:true}).click();
  const list = page.getByRole('tabpanel',{name:'Songs'});
  await expect(list.getByText('Online only',{exact:true})).toBeVisible();
  await page.route('**/api/health**',route=>route.abort('internetdisconnected'));
  await context.setOffline(true);
  await page.evaluate(()=>window.dispatchEvent(new Event('offline')));
  await expect(list.getByText('Downloaded songs appear first',{exact:false})).toBeVisible();
  await expect(list.locator('.track-row').first()).toHaveAccessibleName('Downloaded favorite by Mara Vale');
  const unavailable = list.getByRole('group',{name:'Online only by Mara Vale'});
  await expect(unavailable).toHaveAttribute('data-offline-unavailable','true');
  await unavailable.getByText('Online only',{exact:true}).click();
  await expect(page.locator('#bottom-player-bar')).toHaveCount(0);
});

