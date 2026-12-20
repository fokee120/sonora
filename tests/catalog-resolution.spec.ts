import { expect, test, type Page } from '@playwright/test';

test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

const artist = 'Catalog Fixture';
const album = 'Legacy Release';
const song = { videoId: 'abcdefghijk', title: 'Fixture Song', artist, album, durationSeconds: 30 };
const day = 24 * 60 * 60 * 1000;

async function mockCatalog(page: Page) {
  const state = {
    artistId: 'UCoriginal', albumId: 'MPREoriginal',
    lookups: [] as string[], browses: [] as string[], unavailable: false,
  };
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/account/session') {
      return route.fulfill({ json: { profile: { uid: 'catalog-lookup-fixture' }, expiresAt: Date.now() + 7 * day } });
    }
    if (url.pathname === '/api/ytmusic/search') {
      const filter = url.searchParams.get('filter');
      if (filter === 'artists' || filter === 'albums') {
        state.lookups.push(filter);
        if (state.unavailable) return route.fulfill({ status: 502, json: { error: 'Search unavailable' } });
        return route.fulfill({ json: { artists: [{ name: artist, browseId: state.artistId }],
          albums: [{ title: album, artist, browseId: state.albumId }] } });
      }
      return route.fulfill({ json: { songs: [song] } });
    }
    if (url.pathname.startsWith('/api/ytmusic/browse/')) {
      const id = url.pathname.split('/').at(-1)!;
      state.browses.push(id);
      if (id !== state.artistId && id !== state.albumId) {
        return route.fulfill({ status: 502, json: { error: 'Catalog page no longer available' } });
      }
      return route.fulfill({ json: { browseId: id, title: id === state.artistId ? artist : album, artist,
        kind: id === state.artistId ? 'artist' : 'album', description: 'Recovered catalog page',
        songs: [song], albums: [] } });
    }
    return route.fulfill({ json: { status: 'ok', unchanged: true, songs: [], artists: [], albums: [] } });
  });
  return state;
}

test('catalog name mappings refresh after one day and survive provider outages', async ({ page, context }) => {
  const state = await mockCatalog(page);
  const start = Date.now();
  await page.clock.setFixedTime(start);
  await page.goto('/');
  const resolve = () => page.evaluate(async ({ artist, album }) => {
    const path = '/src/lib/ytmusic/catalog.ts';
    const { resolveArtist, resolveAlbum } = await import(path);
    return Promise.all([resolveArtist(artist), resolveAlbum(album, artist)]);
  }, { artist, album });
  expect(await resolve()).toEqual(['UCoriginal', 'MPREoriginal']);
  await page.reload();
  expect(await resolve()).toEqual(['UCoriginal', 'MPREoriginal']);
  expect(state.lookups).toHaveLength(2);

  await page.clock.setFixedTime(start + day + 1000);
  state.unavailable = true;
  expect(await resolve()).toEqual(['UCoriginal', 'MPREoriginal']);
  expect(state.lookups).toHaveLength(4);
  await context.setOffline(true);
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
  expect(await resolve()).toEqual(['UCoriginal', 'MPREoriginal']);
  expect(state.lookups).toHaveLength(4);

  await context.setOffline(false);
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(true);
  state.unavailable = false;
  state.artistId = 'UCreplacement';
  state.albumId = 'MPREreplacement';
  expect(await resolve()).toEqual(['UCreplacement', 'MPREreplacement']);
  expect(await resolve()).toEqual(['UCreplacement', 'MPREreplacement']);
  expect(state.lookups).toHaveLength(6);
});

for (const kind of ['artist', 'album'] as const) {
  test('Retry can replace a fresh but broken ' + kind + ' mapping', async ({ page }) => {
    const state = await mockCatalog(page);
    await page.goto('/');
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Search' }).click();
    await page.getByRole('searchbox').fill(song.title);
    const row = page.getByRole('group', { name: song.title + ' by ' + artist });
    await expect(row).toBeVisible();
    const original = kind === 'artist' ? state.artistId : state.albumId;
    await page.evaluate(async ({ artist, album, kind }) => {
      const path = '/src/lib/ytmusic/catalog.ts';
      const { resolveArtist, resolveAlbum } = await import(path);
      await (kind === 'artist' ? resolveArtist(artist) : resolveAlbum(album, artist));
    }, { artist, album, kind });
    const replacement = kind === 'artist' ? 'UCreplacement' : 'MPREreplacement';
    if (kind === 'artist') state.artistId = replacement;
    else state.albumId = replacement;
    await row.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('dialog', { name: 'Options for ' + song.title }).getByRole('button', { name: 'Go to ' + kind }).click();
    const detail = page.locator('#' + kind + '-detail-view');
    await expect(detail.getByText('Catalog page no longer available')).toBeVisible();
    await detail.getByRole('button', { name: 'Try again' }).click();
    await expect(detail.getByRole('group', { name: song.title + ' by ' + artist })).toBeVisible();
    await expect(detail.getByRole('button', { name: 'Try again' })).toHaveCount(0);
    expect(state.browses).toEqual([original, replacement]);
  });
}

test('playlist album navigation preserves the release and recognizes saved recording variants',async({page})=>{
  await mockCatalog(page);
  const performer='Release Artist';
  const title='Original Edition';
  const artwork='/themes/gotham/piano.webp';
  const wrongArtwork='/themes/gotham/rooftop.webp';
  const originalId='MPREedition';
  const compilationId='MPREcollection';
  const reissueId='MPREreissue';
  const catalog=[
    {videoId:'bbbbbbbbbbb',title:'Lead Song',artist:performer,album:title,durationSeconds:180},
    {videoId:'ccccccccccc',title:'Second Song',artist:performer,album:title,durationSeconds:205},
    {videoId:'ddddddddddd',title:'Studio Session',artist:performer,album:title,durationSeconds:90},
    {videoId:'eeeeeeeeeee',title:'Uncollected Song',artist:performer,album:title,durationSeconds:110},
  ];
  const source=[
    {...catalog[0],videoId:'aaaaaaaaaaa',albumId:compilationId,thumbnailUrl:artwork},
    {...catalog[1],videoId:'ffffffffffa',album:'Another Release',durationSeconds:206},
    {...catalog[2],videoId:'ffffffffffb',album:'Extended Sessions',durationSeconds:300},
  ];
  await page.route('**/api/ytmusic/search?**',route=>{
    const url=new URL(route.request().url());
    return route.fulfill({json:url.searchParams.get('filter')==='albums'?{albums:[
      {browseId:compilationId,title:'Greatest Hits',artist:performer,artworkUrl:wrongArtwork},
      {browseId:reissueId,title,artist:performer,artworkUrl:wrongArtwork},
      {browseId:originalId,title,artist:performer,artworkUrl:artwork},
    ]}:{songs:[]}});
  });
  await page.route('**/api/ytmusic/browse/**',route=>{
    const id=new URL(route.request().url()).pathname.split('/').at(-1);
    return route.fulfill({json:{browseId:id,kind:'album',title:id===compilationId?'Greatest Hits':title,
      artist:performer,artworkUrl:id===originalId?artwork:wrongArtwork,songs:catalog,albums:[]}});
  });

  await page.goto('/');
  await expect(page.getByRole('navigation',{name:'Main navigation'})).toBeVisible();
  await page.evaluate(async({source})=>{
    const dbPath='/src/lib/db.ts',musicPath='/src/lib/ytmusic/youtubeMusic.ts',appearancePath='/src/lib/appearance.ts';
    const db=(await import(dbPath)).dbService;
    const toTrack=(await import(musicPath)).ytmSongToTrack;
    const tracks=source.map(song=>toTrack(song));
    (await import(appearancePath)).chooseTheme('gotham');
    await db.saveTracks(tracks);
    await db.savePlaylist({id:'test-library',title:'Saved Tracks',trackIds:tracks.map(track=>track.id),createdAt:1,updatedAt:1});
    await db.saveAlbums([
      {id:'catalog:MPREz',title:'Zulu Album',artist:'Bravo Artist',savedAt:3,trackCount:0,duration:0},
      {id:'catalog:MPREa',title:'Alpha Album',artist:'Charlie Artist',savedAt:2,trackCount:0,duration:0},
      {id:'catalog:MPREm',title:'Middle Album',artist:'Alpha Artist',savedAt:1,trackCount:0,duration:0},
    ]);
  },{source});
  await page.reload();
  await page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'Library',exact:true}).click();
  const library=page.locator('#library-view');
  await library.getByRole('tab',{name:'Albums'}).click();
  const titles=library.locator('.catalog-card strong');
  const sort=library.getByRole('combobox',{name:'Sort albums'});
  await expect(titles).toHaveText(['Zulu Album','Alpha Album','Middle Album']);
  await sort.selectOption('artist');
  await expect(titles).toHaveText(['Middle Album','Zulu Album','Alpha Album']);
  await sort.selectOption('title');
  await expect(titles).toHaveText(['Alpha Album','Middle Album','Zulu Album']);
  await page.reload();
  await page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'Library',exact:true}).click();
  await library.getByRole('tab',{name:'Albums'}).click();
  await expect(sort).toHaveValue('title');
  await expect(titles).toHaveText(['Alpha Album','Middle Album','Zulu Album']);

  await library.getByRole('tab',{name:'Playlists'}).click();
  await library.getByText('Saved Tracks',{exact:true}).click();
  await page.getByRole('group',{name:'Lead Song by '+performer}).getByRole('button',{name:'More options'}).click();
  await page.getByRole('dialog',{name:'Options for Lead Song'}).getByRole('button',{name:'Go to album'}).click();
  const detail=page.locator('#album-detail-view');
  await expect(detail.getByRole('heading',{name:title})).toBeVisible();
  await expect(detail.locator('.album-profile-art img')).toHaveAttribute('src',artwork);
  await expect(detail.getByRole('button',{name:'Manage playlists for Lead Song'})).toBeVisible();
  await expect(detail.getByRole('button',{name:'Manage playlists for Second Song'})).toBeVisible();
  await expect(detail.getByRole('button',{name:'Add Studio Session to playlist'})).toBeVisible();
  await expect(detail.getByRole('button',{name:'Add Uncollected Song to playlist'})).toBeVisible();
  await detail.getByRole('button',{name:'Manage playlists for Second Song'}).click();
  const membership=page.getByRole('dialog',{name:'Add to playlist'}).getByRole('button',{name:'Saved Tracks'});
  await expect(membership).toHaveAttribute('aria-pressed','true');
  await membership.click();
  await expect(membership).toHaveAttribute('aria-pressed','false');
  await page.getByRole('button',{name:'Close playlist picker'}).click();
  await expect(detail.getByRole('button',{name:'Add Second Song to playlist'})).toBeVisible();
});
