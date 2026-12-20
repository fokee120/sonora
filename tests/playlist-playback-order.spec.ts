import { test, expect } from '@playwright/test';
import { wave } from './fixtures/bridge-media';

test.use({ serviceWorkers: 'block', viewport: { width: 402, height: 874 }, hasTouch: true });

test.beforeEach(async ({ page }) => {
  await page.route('**/api/**', route => route.fulfill({ json:
    route.request().url().includes('/account/session') ? { profile: { uid: 'fixture', displayName: 'Fixture' }, expiresAt: Date.now() + 86400000 }
      : route.request().url().includes('/account/library') ? { unchanged: true }
      : { status: 'ok', tracks: [], albums: [], artists: [], enabled: false },
  }));
  await page.route('**/api/ytmusic/stream/**', route => route.fulfill({ contentType: 'audio/wav', body: wave(12) }));
  await page.route('**/delayed-art*.png', async route => {
    await new Promise(resolve => setTimeout(resolve, 650));
    await route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="navy"/></svg>' });
  });
  await page.goto('/');
  await expect(page.getByRole('navigation')).toBeVisible();
  await page.evaluate(async () => {
    const playerPath = '/src/lib/audio/PlayerEngine.ts';
    const cachePath = '/src/lib/offline/AudioCache.ts';
    const player = (await import(playerPath)).playerEngine;
    await (await import(cachePath)).audioCache.setLimit(0);
    const titles = ['Delta', 'Charlie', 'Alpha', 'Bravo', 'Echo'];
    const tracks = titles.map((title, index) => ({
      id: 'ytm:' + String(index).padStart(11, '0'), source: 'ytmusic', sourceId: String(index).padStart(11, '0'),
      cloudKey: 'ytmusic://' + String(index).padStart(11, '0'), title,
      artist: ['C', 'A', 'C', 'B', 'D'][index], album: ['A', 'D', 'B', 'E', 'C'][index],
      duration: 12, artworkUrl: '/delayed-art-' + index + '.png',
    }));
    Object.assign(window, { testPlayer: player, testTracks: tracks });
    await player.playPlaylist('test-order', tracks, false, tracks[2]);
  });
});

test('playlist song with a different catalog ID is revealed on its album and Aero shuffle is visible', async ({page}) => {
  const name = 'You Might Need Somebody';
  const artist = 'Randy Crawford';
  const album = 'Secret Combination';
  const original = {id:'ytm:aaaaaaaaaaa', source:'ytmusic', sourceId:'aaaaaaaaaaa', cloudKey:'ytmusic://aaaaaaaaaaa',
    title:name, artist, album, albumId:'MPREfixture', duration:12};
  const songs = Array.from({length:12}, (_, index) => ({videoId:String(index + 1).padStart(11,'0'),
    title:index === 9 ? name : 'Album song ' + index, artist, album, durationSeconds:12}));
  await page.route('**/api/ytmusic/browse/MPREfixture', route => route.fulfill({json:{
    browseId:'MPREfixture',kind:'album',title:album,artist,songs,albums:[],
  }}));
  await page.evaluate(async track => {
    const dbPath = '/src/lib/db.ts', appearancePath = '/src/lib/appearance.ts';
    const db = (await import(dbPath)).dbService;
    await db.saveTracks([track]);
    await db.savePlaylist({id:'album-source',title:'Album source',trackIds:[track.id],createdAt:1,updatedAt:1});
    (await import(appearancePath)).chooseTheme('aero');
  }, original);
  await page.reload();
  const startup = page.getByRole('button',{name:'Open Sonora'});
  if (await startup.isVisible()) await startup.click();
  await page.getByRole('navigation').getByRole('button',{name:'Library'}).click();
  await page.locator('#library-view').getByText('Album source',{exact:true}).click();
  const shuffle = page.locator('#playlist-detail-view').getByRole('button',{name:'Shuffle',exact:true});
  const off = await shuffle.evaluate(el => getComputedStyle(el).backgroundImage);
  await shuffle.click();
  await expect(shuffle).toHaveAttribute('aria-pressed','true');
  expect(await shuffle.evaluate(el => getComputedStyle(el).backgroundImage)).not.toBe(off);
  const appearance = await page.evaluate(async () => {
    const appearancePath = '/src/lib/appearance.ts';
    const {chooseTheme} = await import(appearancePath);
    const button = document.querySelector('#playlist-detail-view .action-button[aria-pressed]') as HTMLButtonElement;
    const styles: Record<string, string[]> = {};
    for (const theme of ['classic','aero','retro','notebook','gotham','pink','comics']) {
      chooseTheme(theme);
      const values = [];
      for (const state of ['false','true']) {
        button.setAttribute('aria-pressed',state);
        await new Promise(resolve => setTimeout(resolve, 250));
        const style = getComputedStyle(button);
        values.push([style.backgroundImage,style.backgroundColor,style.color,style.boxShadow,style.borderColor,style.outlineStyle,style.outlineWidth].join('|'));
      }
      styles[theme] = values;
    }
    chooseTheme('aero');
    button.setAttribute('aria-pressed','true');
    return styles;
  });
  for (const values of Object.values(appearance)) expect(values[0]).not.toBe(values[1]);
  await page.getByRole('button',{name:'Open player for '+name,exact:true}).click();
  await page.getByRole('button',{name:'Open album '+album}).click();
  const row = page.locator('#album-detail-view [data-track-id="ytm:00000000010"]');
  await expect(row).toHaveAttribute('data-playlist-reveal','');
  await expect(row).toBeInViewport({ratio:.9});
  await expect(row.locator('.track-row')).toHaveAttribute('data-current','true');
  await expect(row.locator('.track-row > div:first-child')).toBeHidden();
  await page.setViewportSize({width:1280,height:900});
  await expect(row.getByRole('button',{name:'Pause '+name})).toBeVisible();
  await expect(page.locator('#album-detail-view .album-back')).toBeInViewport();
});

test('playlist ordering follows each sort without reloading the active song', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const path = '/src/lib/playlistOrder.ts';
    const { sortPlaylistTracks } = await import(path);
    const { testPlayer: player, testTracks: tracks } = window as any;
    const id = tracks[2].id;
    const output = [];
    for (const sort of ['custom', 'date-new', 'date-old', 'artist', 'album', 'title']) {
      const order = sortPlaylistTracks(tracks, sort, [tracks[4].id, tracks[2].id, tracks[0].id]);
      const src = player.audio.src;
      const time = player.audio.currentTime;
      const before = player.audio;
      player.setPlaylistOrder('test-order', order);
      const queue = player.getQueue();
      output.push({ sort, ids: queue.map(item => item.track.title), at: queue[player.getQueueIndex()].track.id,
        preserved: player.audio === before && player.audio.src === src && player.audio.currentTime >= time });
      player.toggleShuffle();
      player.setPlaylistOrder('test-order', order);
      player.toggleShuffle();
      if (player.getQueue().map(item => item.track.id).join() !== order.map(item => item.id).join()) throw Error('Shuffle restoration failed');
    }
    const waitFor = (title: string) => new Promise<void>(resolve => {
      const stop = player.subscribe(state => { if (state.currentTrack?.title === title && state.isPlaying) { queueMicrotask(() => stop()); resolve(); } });
    });
    player.next();
    await waitFor('Bravo');
    player.previous(true);
    await waitFor('Alpha');
    const previous = player.getState().currentTrack.title;
    player.audio.dispatchEvent(new Event('ended'));
    await waitFor('Bravo');
    const next = player.getState().currentTrack.title;
    player.setRepeatMode('one');
    player.seek(6);
    const restarted = new Promise<void>(resolve => {
      const stop = player.subscribe(state => {
        if (state.currentTrack?.title === 'Bravo' && state.isPlaying && state.currentTime < 1) {
          queueMicrotask(() => stop());
          resolve();
        }
      });
    });
    player.audio.dispatchEvent(new Event('ended'));
    await restarted;
    return { output, id, previous, next, repeat: player.getState().currentTrack.title };
  });
  expect(result.output.map(row => row.ids)).toEqual([
    ['Echo', 'Alpha', 'Delta', 'Charlie', 'Bravo'], ['Echo', 'Bravo', 'Alpha', 'Charlie', 'Delta'],
    ['Delta', 'Charlie', 'Alpha', 'Bravo', 'Echo'], ['Charlie', 'Bravo', 'Delta', 'Alpha', 'Echo'],
    ['Delta', 'Alpha', 'Echo', 'Charlie', 'Bravo'], ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'],
  ]);
  expect(result.output.every(row => row.at === result.id && row.preserved)).toBe(true);
  // Previous from Bravo returns to Alpha. Automatic next is Bravo.
  expect(result.previous).toBe('Alpha');
  expect(result.next).toBe('Bravo');
  expect(result.repeat).toBe('Bravo');
});

test('changing the playlist sort control immediately changes Next', async ({ page }) => {
  await page.evaluate(async () => {
    const dbPath = '/src/lib/db.ts';
    const { dbService } = await import(dbPath);
    const tracks = (window as any).testTracks;
    await dbService.saveTracks(tracks);
    await dbService.savePlaylist({
      id: 'sort-ui', title: 'Sort UI fixture', trackIds: tracks.map(track => track.id),
      createdAt: 1, updatedAt: 1, playback: { sort: 'date-old', shuffle: false },
    });
  });
  await page.reload();
  await page.getByRole('navigation').getByRole('button', { name: 'Library' }).click();
  await page.locator('#library-view').getByText('Sort UI fixture', { exact: true }).click();
  await page.getByRole('group', { name: 'Alpha by C' }).getByText('Alpha', { exact: true }).click();
  const mini = page.locator('.mini-track');
  await expect(mini).toHaveAttribute('aria-label', 'Open player for Alpha');
  await page.getByLabel('Sort playlist', { exact: true }).selectOption('date-new');
  await expect.poll(() => page.evaluate(async () => {
    const path = '/src/lib/audio/PlayerEngine.ts';
    const { playerEngine } = await import(path);
    return playerEngine.getQueue()[playerEngine.getQueueIndex() + 1]?.track.title;
  })).toBe('Charlie');
  await page.locator('.mini-transport').getByTitle('Next track').click();
  await expect(mini).toHaveAttribute('aria-label', 'Open player for Charlie');
});

test('player swipes track touch, cancel cleanly, and skip once per gesture', async ({ page, context }) => {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  const layouts = async () => (await cdp.send('Performance.getMetrics')).metrics.find(metric => metric.name === 'LayoutCount')!.value;
  const moveLayouts: number[] = [];
  const mini = page.locator('.mini-track');
  const expanded = page.locator('.player-art-stage');
  const touch = (type, x?: number, y?: number) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: x === undefined ? [] : [{ x, y: y! }] });
  async function swipe(target, offset: number, cancel = false) {
    const rect = await target.boundingBox();
    if (!rect) throw Error('Player surface unavailable');
    const x = rect.x + Math.min(rect.width * .7, rect.width - 12);
    const y = rect.y + rect.height / 2;
    const selector = target === mini ? '.mini-deck-art' : '.expanded-track-slide';
    const deck = page.locator(selector);
    const front = deck.locator('[data-page="front"]');
    const under = deck.locator('[data-page="under"]');
    await touch('touchStart', x, y);
    const before = await layouts();
    for (const fraction of [.25, .5, .75, 1]) await touch('touchMove', x + offset * fraction, y);
    moveLayouts.push(await layouts() - before);
    await expect.poll(() => front.evaluate((element, sign) =>
      new DOMMatrix(getComputedStyle(element).transform).m41 * sign / element.getBoundingClientRect().width, Math.sign(offset))).toBeGreaterThan(.15);
    const copy = page.locator(target === mini ? '.mini-deck-copy' : '.player-track-label');
    await expect(copy.locator(':scope > div')).toHaveCount(1);
    await expect(copy.locator(':scope > div')).toHaveCSS('transform', 'none');
    await expect(copy.locator(':scope > div')).toHaveCSS('opacity', '1');
    await expect(under).toHaveCount(1);
    await expect(under).toHaveCSS('transform', 'none');
    const incoming = await under.getAttribute('data-track-id');
    const outgoing = await front.getAttribute('data-track-id');
    if (!cancel) {
      await deck.evaluate((element, { sign, outgoing }) => {
        const readTravel = () => {
          const layer = element.querySelector('[data-page="front"]')!;
          return new DOMMatrix(getComputedStyle(layer).transform).m41 * sign / layer.getBoundingClientRect().width;
        };
        const beforeRelease = readTravel();
        const player = (window as any).testPlayer;
        const method = sign < 0 ? 'next' : 'previous';
        const transport = player[method];
        player[method] = (...args: unknown[]) => {
          (window as any).releaseTravel = readTravel() - beforeRelease;
          player[method] = transport;
          return transport.apply(player, args);
        };
        (window as any).deckRelease = new Promise<number[]>((resolve) => {
          window.addEventListener('touchend', () => {
            const distances: number[] = [];
            const sample = () => {
              const layer = element.querySelector('[data-page="front"]');
              if (!layer || layer.getAttribute('data-track-id') !== outgoing || distances.length >= 45) {
                resolve(distances);
              } else {
                distances.push(new DOMMatrix(getComputedStyle(layer).transform).m41 * sign / layer.getBoundingClientRect().width);
                requestAnimationFrame(sample);
              }
            };
            sample();
          }, { once: true, capture: true });
        });
      }, { sign: Math.sign(offset), outgoing });
    }
    await touch(cancel ? 'touchCancel' : 'touchEnd');
    await expect(under).toHaveCount(0);
    await expect(front).toHaveAttribute('data-track-id', cancel ? outgoing! : incoming!);
    if (!cancel) {
      const distances: number[] = await page.evaluate(() => (window as any).deckRelease);
      expect(await page.evaluate(() => (window as any).releaseTravel)).toBeGreaterThan(.002);
      expect(distances.length).toBeGreaterThan(2);
      expect(Math.max(...distances)).toBeGreaterThan(distances[0] + .15);
      expect(distances.slice(1).every((value, index) => value + .012 >= distances[index])).toBe(true);
    }
  }
  await expect(mini).toHaveAccessibleName('Open player for Alpha');
  await swipe(mini, -70, true);
  await expect(mini).toHaveAccessibleName('Open player for Alpha');
  await swipe(mini, -66);
  await expect(mini).toHaveAccessibleName('Open player for Bravo');
  await swipe(mini, -66);
  await expect(mini).toHaveAccessibleName('Open player for Echo');
  await mini.click();
  await expect(expanded).toBeVisible();
  await expect.poll(async () => (await expanded.boundingBox())!.y).toBeLessThan(350);
  await swipe(expanded, 84, true);
  await swipe(expanded, 84);
  await expect(mini).toHaveAttribute('aria-label', 'Open player for Bravo');
  await swipe(expanded, 84);
  await expect(mini).toHaveAttribute('aria-label', 'Open player for Alpha');
  await expect(page.locator('.expanded-track-frame:not([data-page=standby])')).toHaveCount(1);
  await expect(page.locator('.player-heading-frame')).toHaveCount(1);
  console.log('Layout passes during four touch moves per gesture:', moveLayouts);
});

test('skip buttons drive the same stationary-cover reveal in both players', async ({ page }) => {
  const mini = page.locator('.mini-track');
  for (const [controls, deck, title] of [
    ['.mini-transport', '.mini-deck-art', 'Bravo'],
    ['.player-transport', '.expanded-track-slide', 'Echo'],
  ]) {
    if (controls === '.player-transport') await mini.click();
    const surface = page.locator(deck);
    const front = surface.locator('[data-page="front"]');
    const under = surface.locator('[data-page="under"]');
    const previous = await front.getAttribute('data-track-id');
    await page.locator(controls).getByTitle('Next track').click();
    await expect(under).toHaveCSS('transform', 'none');
    await expect(front).toHaveAttribute('data-track-id', previous!);
    await expect(mini).toHaveAttribute('aria-label', 'Open player for ' + title);
    const text = page.locator(controls === '.mini-transport' ? '.mini-deck-copy' : '.player-track-label');
    await expect(text.locator(':scope > div').filter({ hasText: title })).toHaveCSS('transform', 'none');
    await expect(text.locator(':scope > div')).toHaveCount(1);
    await expect(under).toHaveCount(0);
    await expect(front).not.toHaveAttribute('data-track-id', previous!);
  }
});

test('expanded player keeps its layout while the next song is loading', async ({ page }) => {
  const mini = page.locator('.mini-track');
  await mini.click();
  const sheet = page.getByRole('dialog', { name: 'Now playing' });
  await expect.poll(() => sheet.evaluate(el => getComputedStyle(el).transform)).toBe('none');
  const artwork = sheet.locator('.player-art-stage');
  const before = (await artwork.boundingBox())!;
  let finish!: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  await page.route(/\/api\/ytmusic\/stream\/00000000003(?:\?|$)/, async route => {
    await waiting;
    await route.fulfill({ contentType: 'audio/wav', body: wave(12) });
  });
  try {
    await sheet.getByTitle('Next track').click();
    await expect(sheet.getByRole('button', { name: 'Cancel loading' })).toBeVisible();
    await expect(sheet.locator('.player-status')).toBeEmpty();
    const during = (await artwork.boundingBox())!;
    expect(during.y).toBeCloseTo(before.y, 0);
    expect(during.height).toBeCloseTo(before.height, 0);
  } finally {
    finish();
  }
});

for (const viewport of [{ width: 402, height: 874 }, { width: 844, height: 390 }]) {
  test('lyrics do not move the expanded player at ' + viewport.width + 'px', async ({ page }) => {
    await page.setViewportSize(viewport);
    let finish!: () => void;
    const waiting = new Promise<void>(resolve => { finish = resolve; });
    await page.route('**/api/lyrics?*', async route => {
      await waiting;
      await route.fulfill({ json: { text: 'One line\nAnother line' } });
    });
    const sheet = page.getByRole('dialog', { name: 'Now playing' });
    const preview = sheet.locator('.lyrics-preview');
    const anchors = ['.player-art-stage', '.player-song-heading', '.player-timeline', '.player-transport'];
    const geometry = () => Promise.all(anchors.map(selector => sheet.locator(selector).boundingBox()));
    try {
      await page.locator('.mini-track').click();
      await expect.poll(() => sheet.evaluate(el => getComputedStyle(el).transform)).toBe('none');
      await expect(preview).toHaveCount(0);
      const before = await geometry();
      finish();
      await expect(preview).toContainText('Another line');
      const after = await geometry();
      for (const [index, rect] of after.entries()) {
        expect(rect!.x).toBeCloseTo(before[index]!.x, 0);
        expect(rect!.y).toBeCloseTo(before[index]!.y, 0);
        expect(rect!.width).toBeCloseTo(before[index]!.width, 0);
        expect(rect!.height).toBeCloseTo(before[index]!.height, 0);
      }
    } finally {
      finish();
    }
  });
}

test('a short mini swipe reveals the already-decoded cover without moving the title', async ({ page }) => {
  const deck = page.locator('.mini-deck-art');
  const standby = deck.locator('[data-page="standby"][data-track-id="ytm:00000000003"] img');
  await expect.poll(() => standby.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  const cover = deck.locator('[data-page="front"]');
  const box = (await cover.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 27, box.y + box.height / 2, { steps: 6 });
  await expect.poll(() => cover.evaluate(el => new DOMMatrix(getComputedStyle(el).transform).m41)).toBeLessThan(-12);
  const revealed = deck.locator('[data-page="under"] img');
  await expect.poll(() => revealed.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  await expect(page.locator('.mini-deck-copy .mini-track-frame')).toHaveCSS('transform', 'none');
  await page.mouse.move(box.x + box.width / 2 - 12, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(deck.locator('[data-page="under"]')).toHaveCount(0);
  await expect(cover).toHaveAttribute('data-track-id', 'ytm:00000000002');
  await expect(cover).toHaveCSS('clip-path', 'none');
});

test('a quick reverse during a slide restores a single unmasked cover on both players', async ({ page }) => {
  const mini = page.locator('.mini-track');
  await mini.click();
  const large = page.locator('.expanded-track-slide');
  const miniDeck = page.locator('.mini-deck-art');
  const current = await large.locator('[data-page="front"]').getAttribute('data-track-id');
  await page.evaluate(async () => {
    const player = (window as any).testPlayer;
    const tracks = (window as any).testTracks;
    const go = (title: string) => new Promise<void>(resolve => {
      const stop = player.subscribe(state => {
        if (state.currentTrack?.title === title) { queueMicrotask(() => stop()); resolve(); }
      });
    });
    document.querySelector<HTMLButtonElement>('.player-transport [title="Next track"]')!.click();
    if (player.getState().currentTrack.title !== 'Bravo') await go('Bravo');
    await new Promise(requestAnimationFrame);
    player.previous(true);
    if (player.getState().currentTrack.title !== 'Alpha') await go('Alpha');
    const selected = tracks[2].id;
    (window as any).duplicateFrames = [];
    for (let i = 0; i < 8; i++) {
      await new Promise(requestAnimationFrame);
      (window as any).duplicateFrames.push(document.querySelectorAll(
        '.expanded-track-slide [data-track-id="' + selected + '"]',
      ).length);
    }
  });
  expect(await page.evaluate(() => (window as any).duplicateFrames)).toEqual(Array(8).fill(1));
  for (const deck of [large, miniDeck]) {
    await expect(deck.locator('[data-page="under"]')).toHaveCount(0);
    const front = deck.locator('[data-page="front"]');
    await expect(front).toHaveAttribute('data-track-id', current!);
    await expect(front).toHaveCSS('clip-path', 'none');
    await expect(front).toHaveCSS('transform', 'none');
    await expect(front.locator('img')).toBeVisible();
  }
});

const revealTracks = Array.from({ length: 66 }, (_, index) => {
  const tag = String(index).padStart(2, '0');
  const sourceId = String(index + 100).padStart(11, '0');
  return {
    id: 'ytm:' + sourceId, source: 'ytmusic' as const, sourceId, cloudKey: 'ytmusic://' + sourceId,
    title: 'Song ' + tag, artist: 'Artist ' + tag, album: 'Album ' + tag, duration: 12,
  };
});
const revealTrack = revealTracks[54];

test('the player scrolls to the same song in each playlist sort, including when filtered out', async ({ page }) => {
  test.setTimeout(55_000);
  await page.evaluate(async tracks => {
    const dbPath = '/src/lib/db.ts';
    const db = (await import(dbPath)).dbService;
    await db.saveTracks(tracks);
    await db.savePlaylist({
      id: 'find-playing', title: 'Find playing', trackIds: tracks.map(track => track.id),
      customOrder: tracks.map(track => track.id).reverse(), createdAt: 1, updatedAt: 1,
    });
  }, revealTracks);
  await page.reload();
  await page.getByRole('navigation').getByRole('button', { name: 'Library' }).click();
  await page.locator('#library-view').getByText('Find playing', { exact: true }).click();
  await page.evaluate(async ({ tracks, track }) => {
    const path = '/src/lib/audio/PlayerEngine.ts';
    await (await import(path)).playerEngine.playPlaylist('find-playing', tracks, false, track);
  }, { tracks: revealTracks, track: revealTrack });

  const pane = page.locator('#main-content-scroll');
  const row = pane.locator('[data-track-id="' + revealTrack.id + '"]');
  const filter = pane.getByRole('textbox', { name: 'Find in playlist' });
  for (const order of ['title', 'artist', 'album', 'date-new', 'date-old', 'custom']) {
    await pane.getByLabel('Sort playlist').selectOption(order);
    if (order === 'artist') {
      await filter.fill('filtered-out example');
      await expect(row).toHaveCount(0);
    }
    await pane.evaluate(el => { el.scrollTop = 0; });
    await page.getByRole('button', { name: 'Open player for ' + revealTrack.title, exact: true }).click();
    await page.getByRole('button', { name: 'Open source playlist for ' + revealTrack.title }).click();
    await expect(page.getByRole('dialog', { name: 'Now playing' })).toHaveCount(0);
    await expect(row).toHaveAttribute('data-playlist-reveal', '');
    await expect(row).toBeInViewport({ ratio: .95 });
    await expect(pane.getByLabel('Sort playlist')).toHaveValue(order);
    await expect(row).not.toHaveAttribute('data-playlist-reveal', '');
  }
});

test('a song from a profile playlist is revealed after the playlist finishes loading', async ({ page }) => {
  let respond!: () => void;
  const holding = new Promise<void>(resolve => { respond = resolve; });
  await page.route('**/api/account/profile/friend?playlist=friend-list', async route => {
    await holding;
    await route.fulfill({ json: { name: 'Friend', playlists: [{ id: 'friend-list', title: 'Friend playlist', tracks: revealTracks }] } });
  });
  await page.evaluate(async ({ tracks, track }) => {
    const path = '/src/lib/audio/PlayerEngine.ts';
    await (await import(path)).playerEngine.playPlaylist('friend-list', tracks, false, track, 'friend');
  }, { tracks: revealTracks, track: revealTrack });
  await page.getByRole('button', { name: 'Open player for ' + revealTrack.title, exact: true }).click();
  await page.getByRole('button', { name: 'Open source playlist for ' + revealTrack.title }).click();
  try {
    await expect(page.getByRole('status', { name: 'Loading playlist' })).toBeVisible();
  } finally {
    respond();
  }
  const row = page.locator('#profile-playlist-view [data-track-id="' + revealTrack.id + '"]');
  await expect(row).toHaveAttribute('data-playlist-reveal', '');
  await expect(row).toBeInViewport({ ratio: .95 });
});
