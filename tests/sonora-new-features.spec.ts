import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { wave } from './fixtures/bridge-media';

const track = { id:'ytm:abcdefghijk', source:'ytmusic', sourceId:'abcdefghijk', cloudKey:'ytmusic://abcdefghijk',
  title:'Fixture song', artist:'Fixture artist', album:'Fixture album', duration:1 };
const show = { id:'12345', title:'Fixture podcast', publisher:'Fixture publisher' };
const episode = { id:'podcast:123', cloudKey:'podcast:123', source:'podcast', title:'The first episode',
  artist:show.title, album:show.title, duration:60, mediaUrl:'https://fixture-podcasts.test/episode.wav' };
test.use({ viewport:{ width:402, height:874 }, serviceWorkers:'block', hasTouch:true, reducedMotion:'reduce' });

async function fixture(page: Page, uid = 'sonora-feature-fixture') {
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ json: path === '/api/account/session'
      ? { profile:{uid}, expiresAt:Date.now()+86400000 }
      : { status:'ok', unchanged:true, tracks:[], songs:[], albums:[], artists:[] } });
  });
  await page.goto('/');
  await expect(page.getByRole('navigation', {name:'Main navigation'})).toBeVisible();
}

async function openAiSettings(page: Page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).tap();
  await page.getByRole('button', { name: 'Experimental', exact: true }).tap();
  return page.locator('.ai-settings');
}

test('AI settings keep the saved key when Sonora is closed and remove it durably on request', async ({ page, context }) => {
  await fixture(page);
  const settings = await openAiSettings(page);
  await settings.getByRole('switch', { name: 'Enable Sonora AI' }).tap();
  await settings.getByRole('combobox', { name: 'Provider' }).selectOption('nvidia');
  await settings.getByLabel('Model ID').fill('fixture/model');
  await settings.getByLabel('API key', { exact: true }).fill('fixture-persistent-key');
  await settings.getByRole('button', { name: 'Save AI settings' }).tap();
  await expect(settings.getByRole('status')).toHaveText('AI settings saved.');
  await page.close();

  const reopened = await context.newPage();
  await fixture(reopened);
  const restored = await openAiSettings(reopened);
  await expect(restored.getByRole('combobox', { name: 'Provider' })).toHaveValue('nvidia');
  await expect(restored.getByLabel('Model ID')).toHaveValue('fixture/model');
  await expect(restored.getByLabel('API key', { exact: true })).toHaveValue('fixture-persistent-key');
  await restored.getByRole('button', { name: 'Forget key' }).tap();
  await expect(restored.getByRole('status')).toHaveText('API key removed from this device.');
  await reopened.close();

  const afterForget = await context.newPage();
  await fixture(afterForget);
  const forgotten = await openAiSettings(afterForget);
  await expect(forgotten.getByLabel('API key', { exact: true })).toHaveValue('');
  await expect(forgotten.getByLabel('Model ID')).toHaveValue('fixture/model');
  await expect(forgotten.getByRole('button', { name: 'Forget key' })).toHaveCount(0);
});

test('AI settings recover a key from an older open session and keep it scoped to its Sonora account', async ({ page, context }) => {
  await fixture(page);
  await page.evaluate(() => {
    localStorage.setItem('sonora:ai-preferences', JSON.stringify({ enabled:true, provider:'nvidia', model:'fixture/model' }));
    sessionStorage.setItem('sonora:ai-api-key', 'fixture-legacy-key');
  });
  await page.reload();
  const migrated = await openAiSettings(page);
  await expect(migrated.getByLabel('API key', { exact: true })).toHaveValue('fixture-legacy-key');
  await page.close();

  const openAs = async (uid: string) => {
    const tab = await context.newPage();
    let navigations = 0;
    tab.on('framenavigated', frame => { if (frame === tab.mainFrame()) navigations++; });
    await fixture(tab, uid);
    await expect.poll(() => navigations).toBeGreaterThanOrEqual(2);
    await expect(tab.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
    await expect.poll(() => tab.evaluate(async () => {
      const path = '/src/lib/cloudAccount.ts';
      const account = (await import(path)).accountSnapshot();
      return account.authenticated ? account.profile?.uid : null;
    })).toBe(uid);
    return tab;
  };
  const other = await openAs('sonora-other-fixture');
  const otherSettings = await openAiSettings(other);
  await expect(otherSettings.getByLabel('API key', { exact: true })).toHaveValue('');
  await other.close();

  const original = await openAs('sonora-feature-fixture');
  const originalSettings = await openAiSettings(original);
  await expect(originalSettings.getByLabel('API key', { exact: true })).toHaveValue('fixture-legacy-key');
});

test('AI popouts share history with the chat tab and keep the current playlist context', async ({page}) => {
  await fixture(page);
  const preferences = { enabled:true, provider:'openrouter', model:'fixture/model' };
  await page.evaluate(async ({track, preferences}) => {
    const path = '/src/lib/db.ts';
    const { dbService } = await import(path);
    await dbService.saveTracks([track]);
    await dbService.savePlaylist({id:'ai-seed',title:'Seed mix',trackIds:[track.id],updatedAt:1,createdAt:1});
    localStorage.setItem('sonora:ai-preferences', JSON.stringify(preferences));
    sessionStorage.setItem('sonora:ai-api-key', 'fixture-key');
  }, {track, preferences});
  await page.reload();
  await page.route('**/api/ai/chat', route => {
    const request = route.request().postDataJSON();
    expect(request).toMatchObject({provider:'openrouter',model:'fixture/model',key:'fixture-key',autoApply:true});
    const context = JSON.parse(request.context);
    if (request.messages.at(-1).content === 'What is in my library?') {
      expect(context).toMatchObject({currentView:'library',activePlaylist:null});
      return route.fulfill({json:{message:'You have one playlist.',actions:[]}});
    }
    expect(context).toMatchObject({currentView:'playlist',activePlaylist:{id:'ai-seed',title:'Seed mix'},activePlaylistSongs:[{id:track.id}]});
    expect(request.messages.map((turn: {content: string}) => turn.content)).toContain('You have one playlist.');
    return route.fulfill({json:{message:'I can create a new mix with that song.',actions:[
      {type:'add_to_playlist',playlistId:'missing-playlist',songs:[{id:track.id}]},
      {type:'create_playlist',title:'Assistant mix',songs:[{title:'Missing song',artist:'Missing artist'},{id:track.id,title:track.title,artist:track.artist}]},
      {type:'queue_song',song:{id:track.id}},
    ]}});
  });
  const nav = page.getByRole('navigation', {name:'Main navigation'});
  await expect(nav.getByRole('button',{name:'AI Chat',exact:true})).toBeVisible();
  await nav.getByRole('button',{name:'Library',exact:true}).tap();
  const launcher = page.getByRole('button',{name:'Ask AI',exact:true});
  await expect(launcher).toHaveText('');
  await launcher.tap();
  const dialog = page.getByRole('dialog',{name:'Sonora AI',exact:true});
  await expect(dialog.locator('.ai-context')).toHaveText('Your Library');
  await expect(page.locator('#main-content-scroll')).toHaveAttribute('data-route-view','library');
  const bounds = (await dialog.boundingBox())!;
  expect(bounds.width).toBeLessThanOrEqual(400);
  expect(bounds.height).toBeLessThanOrEqual(460);
  await dialog.getByRole('textbox',{name:'Message Sonora AI'}).fill('What is in my library?');
  await dialog.getByRole('button',{name:'Send message'}).tap();
  await expect(dialog.getByText('You have one playlist.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await launcher.tap();
  await expect(dialog.getByText('You have one playlist.')).toBeVisible();
  await dialog.getByRole('button',{name:'Close AI chat'}).tap();
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button',{name:/^Seed mix/}).tap();
  await launcher.tap();
  await expect(dialog.locator('.ai-context')).toHaveText('Seed mix');
  await expect(dialog.getByText('You have one playlist.')).toHaveCount(0);
  await expect(page.locator('#main-content-scroll')).toHaveAttribute('data-route-view','playlist');
  await dialog.getByRole('button',{name:'Chat history'}).tap();
  await dialog.getByRole('complementary',{name:'Chat history'}).getByRole('button',{name:/^What is in my library/}).tap();
  await expect(dialog.getByText('You have one playlist.')).toBeVisible();
  await dialog.getByRole('textbox',{name:'Message Sonora AI'}).fill('Make a new mix from this playlist');
  await dialog.getByRole('button',{name:'Send message'}).tap();
  const card = page.locator('.ai-music-card').filter({hasText:'Assistant mix'});
  const getMix = () => page.evaluate(async () => {
    const path = '/src/lib/db.ts';
    return (await (await import(path)).dbService.getAllPlaylists()).find((playlist: {title:string}) => playlist.title === 'Assistant mix');
  });
  await expect(card).toContainText('Playlist created');
  await expect(card).toContainText('Couldn’t add Missing song by Missing artist.');
  const songCard = dialog.locator('.ai-music-card').filter({ has: page.locator('.ai-action-song') });
  await expect(songCard.getByLabel('Action applied')).toBeVisible();
  await expect(songCard.getByText(track.title, { exact: true })).toHaveCount(1);
  await expect(songCard.locator('img')).toHaveCount(1);
  await expect(songCard.getByRole('button', { name: 'Play ' + track.title })).toBeVisible();
  await expect(dialog.getByRole('alert')).toHaveText('That playlist is unavailable or read-only.');
  expect(await getMix()).toMatchObject({trackIds:[track.id]});
  await card.getByRole('button',{name:'Open playlist'}).tap();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading',{name:'Assistant mix',exact:true})).toBeVisible();
  await page.locator('#playlist-detail-view').getByRole('button',{name:/^Back/}).tap();
  await nav.getByRole('button',{name:'AI Chat',exact:true}).tap();
  await page.getByRole('button',{name:'Chat history',exact:true}).tap();
  await page.getByRole('complementary',{name:'Chat history'}).getByRole('button',{name:/^What is in my library/}).tap();
  await expect(page.getByText('You have one playlist.')).toBeVisible();
  await expect(page.locator('.ai-music-card').filter({hasText:'Assistant mix'})).toContainText('Playlist created');
});

test('standalone AI chat fits above the keyboard and keeps gestures inside the transcript', async ({page}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { value: true });
    const viewport = Object.assign(new EventTarget(), { height: innerHeight, offsetTop: 0, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { value: viewport });
  });
  await fixture(page);
  await page.evaluate(() => {
    localStorage.setItem('sonora:ai-preferences', JSON.stringify({ enabled:true, provider:'openrouter', model:'fixture/model' }));
    sessionStorage.setItem('sonora:ai-api-key', 'fixture-key');
  });
  await page.reload();
  await page.route('**/api/ai/chat', route => route.fulfill({ json: { message: 'Here are some ideas for your playlist. '.repeat(70), actions: [] } }));
  const nav = page.getByRole('navigation', {name:'Main navigation'});
  await nav.getByRole('button',{name:'AI Chat',exact:true}).tap();
  const composer = page.getByRole('textbox',{name:'Message Sonora AI'});
  await composer.fill('Suggest some songs');
  await page.getByRole('button', {name:'Send message'}).tap();
  await expect(page.locator('.ai-turn[data-role="assistant"]')).toBeVisible();
  await composer.focus();
  const resize = (height: number, offsetTop: number) => page.evaluate(({ height, offsetTop }) => {
    Object.assign(window.visualViewport!, { height, offsetTop });
    window.visualViewport!.dispatchEvent(new Event('resize'));
    window.visualViewport!.dispatchEvent(new Event('scroll'));
  }, { height, offsetTop });
  await resize(470, 24);
  await expect(nav).toBeHidden();
  const form = page.locator('.ai-composer');
  await expect.poll(async () => { const {y, height} = (await form.boundingBox())!; return y + height; }).toBeLessThanOrEqual(494);
  await expect(composer).toBeFocused();
  expect(await composer.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
  await composer.fill('Still typing');
  await expect(page.getByRole('button', {name:'Send message'})).toBeEnabled();

  const blocked = (selector: string, type: string, fingers = 1) => page.locator(selector).evaluate((element, {type, fingers}) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'touches', { value: { length: fingers } });
    return !element.dispatchEvent(event);
  }, { type, fingers });
  expect(await blocked('.ai-chat-header', 'gesturestart')).toBe(true);
  expect(await blocked('.ai-chat-header', 'touchmove')).toBe(true);
  expect(await blocked('.ai-transcript', 'touchmove', 2)).toBe(true);
  expect(await blocked('.ai-transcript', 'touchmove')).toBe(false);
  const log = page.getByRole('log', {name:'Sonora AI conversation'});
  await log.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await log.hover();
  const tail = await log.evaluate(el => el.scrollTop);
  expect(tail).toBeGreaterThan(0);
  await page.mouse.wheel(0, -250);
  await expect.poll(() => log.evaluate(el => el.scrollTop)).toBeLessThan(tail);
  await page.mouse.move(75, 95);
  await page.mouse.down();
  await page.mouse.move(338, 96, {steps:8});
  await page.mouse.up();
  await expect(page.locator('#main-content-scroll')).toHaveAttribute('data-route-view','chat');

  await composer.blur();
  await resize(874, 0);
  await expect(nav).toBeVisible();
  await expect.poll(async () => { const {y, height} = (await form.boundingBox())!; return y + height; }).toBeGreaterThan(600);
  await nav.getByRole('button',{name:'Library',exact:true}).tap();
  expect(await blocked('#main-content-scroll', 'gesturestart')).toBe(false);
});

test('AI chat history slides away on an outside press and restores a saved conversation without repeating actions', async ({page}) => {
  await fixture(page);
  await page.evaluate(() => {
    localStorage.setItem('sonora:ai-preferences', JSON.stringify({ enabled:true, provider:'openrouter', model:'fixture/model' }));
    sessionStorage.setItem('sonora:ai-api-key', 'fixture-key');
  });
  await page.reload();
  let requests = 0;
  await page.route('**/api/ai/chat', route => {
    requests++;
    return route.fulfill({ json: { message:'Putting your mix together.', actions:[{ type:'create_playlist', title:'History mix', songs:[] }] } });
  });
  const openChat = () => page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'AI Chat',exact:true}).tap();
  const history = page.getByRole('button',{name:'Chat history',exact:true});
  const panel = page.getByRole('complementary',{name:'Chat history'});
  await openChat();
  await history.tap();
  await expect(panel).toContainText('No previous chats.');
  await page.getByText('Sonora AI', {exact:true}).first().tap({position:{x:4,y:10}});
  await expect(history).toHaveAttribute('aria-expanded','false');
  await expect(panel).toHaveCount(0);
  await page.getByRole('textbox',{name:'Message Sonora AI'}).fill('Create a playlist called History mix');
  await page.getByRole('button',{name:'Send message'}).tap();
  await expect(page.locator('.ai-music-card')).toContainText('Playlist created');
  await page.getByRole('button',{name:'New chat'}).tap();
  await expect(page.getByText('Putting your mix together.')).toHaveCount(0);
  await page.reload();
  await openChat();
  await history.tap();
  await panel.getByRole('button',{name:/Create a playlist called History mix/}).tap();
  await expect(panel).toHaveCount(0);
  await expect(page.getByText('Putting your mix together.')).toBeVisible();
  await expect(page.locator('.ai-music-card')).toContainText('Playlist created');
  expect(requests).toBe(1);
  const matches = await page.evaluate(async () => {
    const path = '/src/lib/db.ts';
    const { dbService } = await import(path);
    return (await dbService.getAllPlaylists()).filter((playlist: {title:string}) => playlist.title === 'History mix').length;
  });
  expect(matches).toBe(1);
});

test('AI chat history includes earlier Library and playlist chats and follows a reply across views', async ({page}) => {
  await fixture(page);
  await page.evaluate(() => {
    const save = (uid: string, scope: string, title: string) => {
      const chat = { id: title, title, turns: [{ id: 1, role: 'user', content: title }], updatedAt: 10, cards: {} };
      localStorage.setItem('sonora:ai-history:' + JSON.stringify([uid, scope]), JSON.stringify([chat]));
    };
    save('sonora-feature-fixture', 'library', 'Earlier Library chat');
    save('sonora-feature-fixture', 'playlist:one', 'Earlier playlist chat');
    save('different-user', 'library', 'Another account’s chat');
    localStorage.setItem('sonora:ai-preferences', JSON.stringify({ enabled:true, provider:'nvidia', model:'fixture/model' }));
    sessionStorage.setItem('sonora:ai-api-key', 'fixture-key');
  });
  await page.reload();
  let release: () => void = () => {};
  const delay = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/ai/chat', async route => {
    await delay;
    await route.fulfill({ json: { message:'Your conversation followed you here.', actions:[
      { type:'create_playlist', title:'Continuing mix', songs:[] },
    ] } });
  });
  const nav = page.getByRole('navigation',{name:'Main navigation'});
  await nav.getByRole('button',{name:'Library',exact:true}).tap();
  await page.getByRole('button',{name:'Ask AI',exact:true}).tap();
  const popup = page.getByRole('dialog',{name:'Sonora AI',exact:true});
  await popup.getByRole('textbox',{name:'Message Sonora AI'}).fill('Start a new mix from the library');
  await popup.getByRole('button',{name:'Send message'}).tap();
  await expect(popup.getByText('Thinking…')).toBeVisible();
  await popup.getByRole('button',{name:'Close AI chat'}).tap();
  await nav.getByRole('button',{name:'AI Chat',exact:true}).tap();
  await page.getByRole('button',{name:'Chat history',exact:true}).tap();
  const panel = page.getByRole('complementary',{name:'Chat history'});
  await expect(panel.getByRole('button',{name:/Earlier Library chat/})).toBeVisible();
  await expect(panel.getByRole('button',{name:/Earlier playlist chat/})).toBeVisible();
  await expect(panel.getByRole('button',{name:/Another account’s chat/})).toHaveCount(0);
  await panel.getByRole('button',{name:/Start a new mix from the library/}).tap();
  await expect(page.getByText('Thinking…')).toBeVisible();
  release();
  await expect(page.getByText('Your conversation followed you here.')).toBeVisible();
  await expect(page.locator('.ai-music-card')).toContainText('Playlist created');
});

test('Share song sends one public URL and prepares the same preview in the background', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'share', { value: async (data: ShareData) => {
      document.body.dataset.share = JSON.stringify(data);
    } });
  });
  await fixture(page);
  await page.route('**/api/health?*', route => route.fulfill({
    json: { status: 'ok', publicSongShareOrigin: 'https://sonora.example.test' },
  }));
  await page.evaluate(async track => {
    const path = '/src/lib/db.ts';
    await (await import(path)).dbService.saveTracks([track]);
  }, track);
  await page.reload();
  await page.route('**/api/share/song/*/preview/*', route => route.fulfill({ status: 202 }));
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Library', exact: true }).tap();
  await page.getByRole('tab', { name: 'Songs', exact: true }).tap();
  await page.getByRole('button', { name: 'More options', exact: true }).tap();
  const preparing = page.waitForRequest(req => req.url().includes('/api/share/song/abcdefghijk/preview/'));
  await page.getByRole('button', { name: 'Share song', exact: true }).tap();
  await expect(page.locator('body')).toHaveAttribute('data-share', /https:\/\/sonora\.example\.test\/share\/song\/abcdefghijk/);
  const shared = JSON.parse((await page.locator('body').getAttribute('data-share'))!);
  expect(Object.keys(shared).sort()).toEqual(['title', 'url']);
  const link = new URL(shared.url);
  expect(link.searchParams.get('title')).toBe(track.title);
  expect(link.searchParams.get('artist')).toBe(track.artist);
  const request = await preparing;
  expect(request.method()).toBe('POST');
  expect(new URL(request.url()).pathname).toBe('/api/share/song/abcdefghijk/preview/' + link.searchParams.get('preview'));
  await expect(page.getByRole('dialog', { name: 'Share song', exact: true })).toHaveCount(0);
});

test('playlist entrances keep the Library and playlist layers separate in every theme', async ({page}) => {
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
  await fixture(page);
  await page.evaluate(async () => {
    const path = '/src/lib/db.ts';
    const { dbService } = await import(path);
    await dbService.savePlaylist({id:'slide-fixture',title:'Slide fixture',trackIds:[],updatedAt:1,createdAt:1});
  });
  await page.reload();
  await expect(page.locator('html')).toHaveClass(/standalone-app/);
  await page.evaluate(() => {
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      const animation = animate.apply(this, args);
      if (this.closest('[data-page-slide]')) {
        animation.pause();
        animation.currentTime = 52;
      }
      return animation;
    };
  });
  const visitLibrary = () => page.locator('#main-content-scroll').getAttribute('data-route-view').then(async current => {
    if (current === 'library') return;
    if (current === 'playlist') {
      await page.locator('#playlist-detail-view').getByRole('button',{name:/^Back/}).tap();
      return;
    }
    await page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'Library',exact:true}).tap();
  });
  await visitLibrary();
  for (const theme of ['retro','aero','notebook','classic','gotham','pink','comics','spotify']) {
    await page.evaluate(async style => {
      const appearancePath = '/src/lib/appearance.ts';
      (await import(appearancePath)).chooseTheme(style);
    }, theme);
    await expect(page.locator('html')).toHaveAttribute('data-style',theme);
    await page.getByRole('button',{name:/^Slide fixture/}).tap();
    const incoming = page.locator('.detail-pane[data-page-slide]');
    await expect(incoming).toBeVisible();
    const frame = await incoming.evaluate(pane => {
      const previous = document.querySelector<HTMLElement>('.page-pane[data-route-view="library"]')!;
      const bounds = pane.getBoundingClientRect();
      const content = pane.querySelector('.route-content')!;
      const stage = pane.closest('.page-stage')!.getBoundingClientRect();
      const uncovered = (getComputedStyle(previous).clipPath.match(/inset\(0px ([\d.]+)%/)?.[1] ?? '0');
      return {
        ahead: bounds.left > stage.left && bounds.left < stage.right,
        backingVisible: getComputedStyle(previous).visibility === 'visible',
        previousClippedAtEdge: Math.abs((1 - Number(uncovered) / 100) * stage.width - (bounds.left - stage.left)) < 2,
        paneOpacity: getComputedStyle(pane).opacity,
        background: getComputedStyle(pane).backgroundColor,
        fade: Number(getComputedStyle(content).opacity),
      };
    });
    expect(frame, theme).toMatchObject({ahead:true,backingVisible:true,previousClippedAtEdge:true,paneOpacity:'1'});
    expect(frame.background, theme).not.toBe('rgba(0, 0, 0, 0)');
    expect(frame.fade, theme).toBeLessThan(1);
    await page.evaluate(() => {
      for (const pane of document.querySelectorAll('[data-page-slide]')) {
        pane.getAnimations({subtree:true}).filter(animation => animation.playState === 'paused').forEach(animation => animation.finish());
      }
    });
    await expect(page.locator('[data-page-slide]')).toHaveCount(0);
    await expect(page.locator('.page-pane[data-route-view="library"]')).toBeHidden();
    await visitLibrary();
  }
});

test('podcasts live in Search and Library and downloaded episodes play after reconnecting offline', async ({page, context}) => {
  await page.addInitScript(() => localStorage.setItem('sonora:appearance:v1', JSON.stringify({preset:'default',style:'spotify'})));
  await fixture(page);
  await page.route('**/api/podcasts/search?**', route => route.fulfill({json:{shows:[show]}}));
  await page.route('**/api/podcasts/12345', route => route.fulfill({json:{show,episodes:[episode]}}));
  await page.route(episode.mediaUrl, route => route.fulfill({body:wave(60),contentType:'audio/wav',headers:{'Access-Control-Allow-Origin':'*'}}));
  await page.route('**/api/podcasts/12345/episodes/123/download', route => route.fulfill({body:wave(60),contentType:'audio/wav'}));
  const nav = page.getByRole('navigation',{name:'Main navigation'});
  await nav.getByRole('button',{name:'Your Library',exact:true}).tap();
  const categories = page.getByRole('tablist',{name:'Library categories'});
  await expect(categories.getByRole('tab')).toHaveText(['Playlists','Songs','Albums','Podcasts','Artists']);
  await categories.getByRole('tab',{name:'Podcasts',exact:true}).tap();
  await page.getByRole('button',{name:'Find podcasts',exact:true}).tap();
  const searchCategories = page.getByRole('group',{name:'Search categories'});
  await expect(searchCategories.getByRole('button')).toHaveText(['Songs','Artists','Albums','Podcasts']);
  await expect(searchCategories.getByRole('button',{name:'Podcasts'})).toHaveAttribute('aria-pressed','true');
  await page.getByRole('searchbox',{name:'Search podcasts'}).fill('fixture');
  await page.locator('#search-view .playlist-library-open').getByText(show.title).tap();
  await page.getByRole('button',{name:'Follow',exact:true}).tap();
  await expect(page.getByRole('button',{name:'Following',exact:true})).toHaveAttribute('aria-pressed','true');
  await page.getByRole('button',{name:'Play The first episode',exact:true}).tap();
  await expect(page.getByRole('button',{name:'Pause The first episode',exact:true})).toBeVisible();
  await expect(page.locator('#bottom-player-bar')).toContainText(episode.title);
  await page.getByRole('button',{name:'Pause The first episode',exact:true}).tap();
  await page.getByRole('button',{name:'Download The first episode',exact:true}).tap();
  await expect(page.getByRole('button',{name:'Remove download for The first episode',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Back to Search',exact:true}).tap();
  await expect(page.getByRole('searchbox',{name:'Search podcasts'})).toHaveValue('fixture');

  // Reopen the app to validate the persisted follow and download index.
  await page.reload();
  await nav.getByRole('button',{name:'Your Library',exact:true}).tap();
  await categories.getByRole('tab',{name:'Podcasts',exact:true}).tap();
  const card = page.locator('#library-view .playlist-library-open').getByText(show.title,{exact:true});
  await expect(card).toBeVisible();
  // The Vite test disables service workers. Warm the parser chunks the production PWA precaches.
  expect(await page.evaluate(async id => {
    const managerPath = '/src/lib/offline/OfflineManager.ts';
    const parserPath = '/src/lib/offline/audioCompleteness.ts';
    const { offlineManager } = await import(managerPath);
    const { readAudioDuration } = await import(parserPath);
    const blob = await offlineManager.audioStorage.get(id);
    return blob && await readAudioDuration(blob);
  }, episode.id)).toBe(60);
  await page.route('**/api/health?**', route => route.abort('internetdisconnected'));
  await context.setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await card.tap();
  await expect(page.getByRole('heading',{name:'Downloaded episodes',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Play The first episode',exact:true}).tap();
  await expect.poll(() => page.evaluate(async () => {
    const path = '/src/lib/audio/PlayerEngine.ts';
    const state = (await import(path)).playerEngine.getState();
    return state.isPlaying && state.playbackSource;
  })).toBe('local');
  await page.getByRole('button',{name:'Back to Library',exact:true}).tap();
  await expect(categories.getByRole('tab',{name:'Podcasts',exact:true})).toHaveAttribute('aria-selected','true');
  await page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'Home',exact:true}).tap();
  await page.locator('.collection-shortcuts').getByRole('button',{name:/Downloads/}).tap();
  await expect(page.getByRole('heading',{name:'Podcast episodes',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Remove download for The first episode',exact:true})).toBeVisible();
});

test('daily and weekly Spotify recap controls clear the spotlight on narrow phones', async ({page}) => {
  await page.addInitScript(() => localStorage.setItem('sonora:appearance:v1', JSON.stringify({preset:'default',style:'spotify'})));
  await page.clock.setFixedTime(new Date('2026-12-07T13:00:00Z'));
  await fixture(page);
  await page.evaluate(async track => {
    const path = '/src/lib/db.ts';
    const { dbService } = await import(path);
    await dbService.addHistory(track.id, track, {id:'today',playedAt:Date.parse('2026-12-07T12:00:00Z')});
    await dbService.addHistory(track.id, track, {id:'last-week',playedAt:Date.parse('2026-12-01T12:00:00Z')});
  }, track);
  await page.getByRole('button',{name:/Listening Recap/}).tap();await page.getByRole('button',{name:'My recap'}).tap();
  for (const width of [320,390,440]) {
    await page.setViewportSize({width,height:844});
    for (const period of ['daily','weekly']) {
      const recap = page.getByRole('region',{name:period === 'daily' ? 'Daily recap' : 'Weekly recap',exact:true});
      const share = recap.getByRole('button',{name:'Share ' + period + ' recap',exact:true});
      await expect(share).toBeVisible();
      const controls = (await recap.locator('.recap-edition-controls').boundingBox())!;
      const button = (await share.boundingBox())!;
      const spotlight = (await recap.locator('.recap-spotlight').boundingBox())!;
      expect(spotlight.y - controls.y - controls.height).toBeGreaterThanOrEqual(12);
      expect(button.x + button.width).toBeLessThanOrEqual(spotlight.x + spotlight.width + 1);
    }
  }
});

test('library category labels stay on one line on narrow phones', async ({page}) => {
  await page.setViewportSize({width:320,height:780});
  await fixture(page);
  await page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'Library',exact:true}).tap();
  const categories = page.getByRole('tablist',{name:'Library categories'});
  for (const theme of ['classic','notebook','retro','spotify']) {
    await page.evaluate(async theme => {
      const module = '/src/lib/appearance.ts';
      (await import(module)).chooseTheme(theme);
    }, theme);
    await expect(categories.getByRole('tab')).toHaveText(['Playlists','Songs','Albums','Podcasts','Artists']);
    const artists = categories.getByRole('tab',{name:'Artists', exact:true});
    expect(await artists.evaluate(button => {
      const range = document.createRange();
      range.selectNodeContents(button.querySelector('span')!);
      const lines = Array.from(range.getClientRects());
      const bounds = button.getBoundingClientRect();
      return lines.length === 1 && lines[0].width <= bounds.width;
    })).toBe(true);
    await artists.tap();
    await expect(artists).toHaveAttribute('aria-selected','true');
  }
});

async function seedBackupDownload(page: Page) {
  await fixture(page);
  await page.evaluate(async ({track, bytes}) => {
    const dbPath = '/src/lib/db.ts';
    const { dbService } = await import(dbPath);
    const blob = new Blob([new Uint8Array(bytes)],{type:'audio/wav'});
    await dbService.saveTracks([track]);
    await dbService.saveAudioBlob(track.id,blob,blob.type);
    await dbService.saveDownloadState({trackId:track.id,status:'completed',progress:100,bytesDownloaded:blob.size,totalBytes:blob.size});
  }, {track, bytes:[...wave(1)]});
}

async function openBackupCard(page: Page) {
  await page.reload();
  await page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'Home',exact:true}).tap();
  await page.locator('.collection-shortcuts').getByRole('button',{name:/Downloads/}).tap();
  return page.locator('#downloads-view section').filter({has: page.getByRole('heading',{name:'Move downloads to another Sonora URL'})});
}

test('download backup saves a real file and restores its audio on a new URL without a download request', async ({page, context}) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'canShare', {value: () => false}));
  await seedBackupDownload(page);
  const card = await openBackupCard(page);
  await card.getByRole('button',{name:'Prepare backup'}).tap();
  await expect(card.getByRole('status')).toHaveText('1 download ready to save.');
  const [download] = await Promise.all([page.waitForEvent('download'), card.getByRole('link',{name:'Download file'}).tap()]);
  expect(download.suggestedFilename()).toBe('Sonora-downloads.sonora-backup');
  expect(await download.failure()).toBeNull();
  const backup = await readFile((await download.path())!);
  expect(backup.subarray(0,8).toString()).toBe('SONORA01');

  const replacement = await context.newPage();
  let networkDownloads = 0;
  await replacement.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/api/ytmusic/download/')) networkDownloads++;
    return route.fulfill({json:path === '/api/account/session' ? {profile:{uid:'sonora-feature-fixture'},expiresAt:Date.now()+86400000}
      : {status:'ok',unchanged:true,tracks:[],songs:[],albums:[],artists:[]}});
  });
  await replacement.goto(page.url().replace('127.0.0.1','localhost'));
  await expect(replacement.getByRole('navigation',{name:'Main navigation'})).toBeVisible();
  const restoreCard = await openBackupCard(replacement);
  const file = {name:download.suggestedFilename(), mimeType:'application/octet-stream', buffer:backup};
  const input = restoreCard.getByLabel('Restore backup',{exact:true});
  await input.setInputFiles(file);
  await expect(restoreCard.getByRole('status')).toHaveText('1 restored · 0 already saved or in progress');
  await input.setInputFiles(file);
  await expect(restoreCard.getByRole('status')).toHaveText('0 restored · 1 already saved or in progress');
  const result = await replacement.evaluate(async track => {
    const dbPath = '/src/lib/db.ts';
    const {dbService} = await import(dbPath);
    const audio = await dbService.getAudioBlob(track.id);
    return {bytes: [...new Uint8Array(await audio.arrayBuffer())], receipt:(await dbService.getDownloadState(track.id))?.status};
  }, track);
  expect(networkDownloads).toBe(0);
  expect(Buffer.from(result.bytes)).toEqual(wave(1));
  expect(result.receipt).toBe('completed');
});

test('download backup shares a named file directly from the save tap', async ({page}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'canShare', {value: ({files}: ShareData) => files?.length === 1 && files[0] instanceof File});
    Object.defineProperty(navigator, 'share', {value: async ({files}: ShareData) => {
      const tapped = navigator.userActivation.isActive;
      const file = files?.[0];
      (window as any).sonoraBackupShare = {tapped, name:file?.name, magic:await file?.slice(0,8).text()};
    }});
  });
  await seedBackupDownload(page);
  const card = await openBackupCard(page);
  await card.getByRole('button',{name:'Prepare backup'}).tap();
  await card.getByRole('button',{name:'Save to Files'}).tap();
  await expect.poll(() => page.evaluate(() => (window as any).sonoraBackupShare)).toEqual({
    tapped:true, name:'Sonora-downloads.sonora-backup', magic:'SONORA01',
  });
  await expect(card.getByRole('link',{name:'Download file'})).toBeVisible();
});

test('download backup exports all available entries in one file and restores earlier parts', async ({page}) => {
  await seedBackupDownload(page);
  const result = await page.evaluate(async ({track, bytes}) => {
    const dbPath = '/src/lib/db.ts', backupPath = '/src/lib/offline/downloadBackup.ts';
    const {dbService} = await import(dbPath);
    const {createDownloadBackup, restoreDownloadBackups} = await import(backupPath);
    const second = {...track, id:'backup-second', title:'é'.repeat(400)};
    const missing = {...track, id:'backup-missing'};
    const blob = new Blob([new Uint8Array(bytes)], {type:'audio/wav'});
    await dbService.saveAudioBlob(second.id, blob, blob.type);
    const backup = await createDownloadBackup([track, second, missing, track], () => {});
    const firstPart = (await createDownloadBackup([track], () => {})).file;
    const secondPart = (await createDownloadBackup([second], () => {})).file;
    await dbService.removeAudioBlob(track.id);
    await dbService.removeAudioBlob(second.id);
    const restored = await restoreDownloadBackups([secondPart, firstPart], () => {});
    const repeat = await restoreDownloadBackups([backup.file], () => {});
    return {name:backup.file.name, count:backup.count, skipped:backup.skipped, restored, repeat,
      firstSize:(await dbService.getAudioBlob(track.id))?.size, secondSize:(await dbService.getAudioBlob(second.id))?.size};
  }, {track, bytes:[...wave(1)]});
  expect(result).toEqual({name:'Sonora-downloads.sonora-backup', count:2, skipped:1,
    restored:{restored:2,skipped:0,errors:[]}, repeat:{restored:0,skipped:2,errors:[]},
    firstSize:wave(1).length, secondSize:wave(1).length});
});

test('Spotify Add to Library saves and removes through Liked Songs', async ({page}) => {
  await page.addInitScript(() => localStorage.setItem('sonora:appearance:v1', JSON.stringify({preset:'default',style:'spotify'})));
  await fixture(page);
  await page.route('**/api/ytmusic/stream/**', route => route.fulfill({body:wave(60),contentType:'audio/wav'}));
  await page.evaluate(async track => {
    const path = '/src/lib/audio/PlayerEngine.ts';
    await (await import(path)).playerEngine.playTrack({...track,duration:60},[track]);
  }, track);
  const player = page.locator('#bottom-player-bar');
  await player.getByRole('button',{name:'Add to Library',exact:true}).tap();
  await expect(player.getByRole('button',{name:'Manage saved song',exact:true})).toBeVisible();
  await page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'Your Library',exact:true}).tap();
  await page.locator('#library-view').getByRole('button',{name:'Liked Songs',exact:true}).tap();
  const liked = page.locator('#playlist-detail-view[data-liked-songs]');
  await expect(liked.getByRole('heading',{name:'Liked Songs',exact:true})).toBeVisible();
  await expect(liked.locator('.track-row-slot')).toHaveCount(1);
  await player.getByRole('button',{name:'Manage saved song',exact:true}).tap();
  await page.getByRole('dialog',{name:'Add to playlist'}).getByRole('button',{name:'Liked Songs',exact:true}).tap();
  await expect(liked.locator('.track-row-slot')).toHaveCount(0);
});

test('Recap ranks catalog genres for older songs with missing metadata', async ({page}) => {
  await fixture(page);
  await page.route('**/api/catalog/genres', route => {
    expect(route.request().postDataJSON()).toMatchObject({songs:[{id:track.id,title:track.title,artist:track.artist}]});
    return route.fulfill({json:[{id:track.id,genre:'Soul'}]});
  });
  await page.evaluate(async track => {
    const path = '/src/lib/db.ts';
    await (await import(path)).dbService.addHistory(track.id, track);
  }, track);
  await page.getByRole('button',{name:/Listening Recap/}).tap();await page.getByRole('button',{name:'My recap'}).tap();
  const genre = page.getByRole('region',{name:'Daily recap'}).getByRole('heading',{name:'Top genres'}).locator('xpath=../..');
  await expect(genre.getByRole('button',{name:/Soul/})).toBeVisible();
  await genre.getByRole('button',{name:/Soul/}).tap();
  await expect(page.getByRole('searchbox',{name:'Search songs'})).toHaveValue('Soul music');
});

test('a delayed desktop seek response cannot play stale audio', async ({page}) => {
  await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let requested = false;
  await page.route('**/api/ytmusic/stream/**', async route => {
    const seek = new URL(route.request().url()).searchParams.get('start') === '45';
    if (seek) { requested = true; await gate; }
    await route.fulfill({body:wave(seek ? 15 : 12),contentType:'audio/wav'});
  });
  await page.evaluate(async track => {
    const path='/src/lib/audio/PlayerEngine.ts';
    (window as any).seekTestEngine=(await import(path)).playerEngine;
    await (window as any).seekTestEngine.playTrack({...track,duration:60});
  }, track);
  const snapshot = () => page.evaluate(() => {
    const engine = (window as any).seekTestEngine;
    const audio = engine.audio as HTMLAudioElement;
    return {src:audio.src, playing:engine.getState().isPlaying, current:engine.getState().currentTime, paused:audio.paused, muted:audio.muted};
  });
  await expect.poll(async () => (await snapshot()).current).toBeGreaterThan(0);
  const previous = (await snapshot()).src;
  try {
    const immediate = await page.evaluate(() => {
      const engine = (window as any).seekTestEngine;
      const audio = engine.audio as HTMLAudioElement;
      engine.seek(45);
      return {paused:audio.paused, muted:audio.muted, oldSourceRemoved:!audio.hasAttribute('src')};
    });
    expect(immediate).toEqual({paused:true,muted:true,oldSourceRemoved:true});
    await expect.poll(() => requested).toBe(true);
    for (let index = 0; index < 3; index++) {
      await page.evaluate(() => new Promise(resolve => setTimeout(resolve,200)));
      expect(await snapshot()).toMatchObject({current:45,playing:false,paused:true,muted:true});
    }
  } finally { release(); }
  await expect.poll(async () => (await snapshot()).current).toBeGreaterThan(45);
  expect(await snapshot()).toMatchObject({playing:true,paused:false,muted:false});
  expect((await snapshot()).src).toContain('start=45');
  expect((await snapshot()).src).not.toBe(previous);
});

for (const fallbackWorks of [true, false]) {
  test(fallbackWorks ? 'a short desktop seek response keeps the queue until the real end'
    : 'a rejected desktop seek range keeps the same song selected', async ({page}) => {
    await fixture(page);
    const first = { ...track, duration: 60 };
    const next = { ...track, id: 'ytm:bcdefghijkl', sourceId: 'bcdefghijkl', cloudKey: 'ytmusic://bcdefghijkl', title: 'Next song', duration: 20 };
    const seekRequests: string[] = [];
    await page.route('**/api/ytmusic/stream/**', route => {
      const parameters = new URL(route.request().url()).searchParams;
      if (!parameters.has('seekRevision')) return route.fulfill({ body: wave(20), contentType: 'audio/wav' });
      seekRequests.push(parameters.get('start')!);
      if (!fallbackWorks) return route.fulfill({ status: 503, json: {error:'seek_stream_unavailable'} });
      return route.fulfill({ body: wave(seekRequests.length === 1 ? .25 : 7), contentType: 'audio/wav' });
    });
    await page.route('**/api/ytmusic/download/**', route => {
      seekRequests.push('unexpected download');
      return route.abort();
    });
    await page.evaluate(async ({ first, next }) => {
      const path = '/src/lib/audio/PlayerEngine.ts';
      const { playerEngine } = await import(path);
      (window as any).seekTestEngine = playerEngine;
      await playerEngine.playTrack(first, [first, next]);
    }, {first, next});
    const state = () => page.evaluate(() => {
      const { currentTrack, currentTime, isPlaying, error } = (window as any).seekTestEngine.getState();
      return { song: currentTrack?.id, currentTime, isPlaying, error };
    });
    await expect.poll(async () => (await state()).isPlaying).toBe(true);
    await page.evaluate(() => (window as any).seekTestEngine.seek(53));
    await expect.poll(() => seekRequests).toEqual(['53','53']);
    if (!fallbackWorks) {
      await expect.poll(async () => (await state()).error).toContain('Press Play to retry');
      expect(await state()).toMatchObject({ song: first.id, currentTime: 53, isPlaying: false });
      return;
    }
    await expect.poll(async () => (await state()).currentTime).toBeGreaterThan(53);
    expect(await page.evaluate(() => (window as any).seekTestEngine.audio.src)).toContain('start=53');
    await page.evaluate(() => (window as any).seekTestEngine.audio.dispatchEvent(new Event('ended')));
    expect(await state()).toMatchObject({ song: first.id, isPlaying: true, error: null });
    await expect.poll(async () => (await state()).song, { timeout: 10_000 }).toBe(next.id);
    expect(seekRequests).toHaveLength(2);
  });
}

test('iPhone online seeks preserve the media source and keep playing after repeated forward and backward jumps', async ({page}) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'userAgent', {
    value:'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Version/26.0 Mobile/15E148 Safari/604.1',
  }));
  await fixture(page);
  const requested: string[] = [];
  const audioFile = wave(180);
  await page.route('**/api/ytmusic/stream/**', route => {
    requested.push(route.request().url());
    const match = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range || '');
    const start = Number(match?.[1] ?? 0);
    const end = match?.[2] ? Math.min(Number(match[2]), audioFile.length - 1) : audioFile.length - 1;
    return route.fulfill({
      status: match ? 206 : 200, body: audioFile.subarray(start, end + 1), contentType: 'audio/wav',
      headers: {
        'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1),
        ...(match ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + audioFile.length } : {}),
      },
    });
  });
  await page.evaluate(async song => {
    const path = '/src/lib/audio/PlayerEngine.ts';
    const { playerEngine } = await import(path);
    (window as any).seekTestEngine = playerEngine;
    await playerEngine.playTrack({ ...song, duration: 180 });
    (window as any).seekTestAudio = (playerEngine as any).audio;
  }, track);
  const snapshot = () => page.evaluate(() => {
    const engine = (window as any).seekTestEngine;
    const audio = engine.audio as HTMLAudioElement;
    const state = engine.getState();
    return { sameElement: audio === (window as any).seekTestAudio, src: audio.src, song: state.currentTrack.id,
      time: state.currentTime, playing: state.isPlaying, paused: audio.paused, error: state.error };
  });
  await expect.poll(async () => (await snapshot()).time).toBeGreaterThan(0);
  const { src } = await snapshot();
  expect(new URL(src).pathname).toMatch(/\/source$/);
  for (const timestamps of [[145], [16], [111, 37, 160], [6]]) {
    await page.evaluate(times => {
      const engine = (window as any).seekTestEngine;
      for (const time of times) engine.seek(time);
      engine.audio.dispatchEvent(new Event('ended'));
    }, timestamps);
    const target = timestamps.at(-1)!;
    await expect.poll(async () => {
      const state = await snapshot();
      return state.playing && !state.paused && state.time > target && state.time < target + 3;
    }).toBe(true);
    expect(await snapshot()).toMatchObject({ src, sameElement: true, song: track.id, error: null });
  }
  expect(new Set(requested)).toEqual(new Set([src]));
});

test('mini-player artwork keeps its own shape across all themes', async ({page}) => {
  await page.setViewportSize({width:320,height:780});
  await fixture(page);
  await page.route('**/api/ytmusic/stream/**', route => route.fulfill({body:wave(30),contentType:'audio/wav'}));
  await page.evaluate(async track => {
    const enginePath = '/src/lib/audio/PlayerEngine.ts';
    await (await import(enginePath)).playerEngine.playTrack({...track,duration:30});
  }, track);
  const cover = page.locator('#bottom-player-bar .mini-deck-art-frame[data-page="front"] .mini-artwork');
  for (const theme of ['classic','notebook','retro','gotham','pink','comics','aero','spotify']) {
    await page.evaluate(async style => {
      const appearancePath = '/src/lib/appearance.ts';
      (await import(appearancePath)).chooseTheme(style);
    }, theme);
    await expect(page.locator('html')).toHaveAttribute('data-style',theme);
    const geometry = await cover.evaluate(element => {
      const button = element.closest('.mini-track')!;
      const frame = element.getBoundingClientRect();
      const bounds = button.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        outerRadius: getComputedStyle(button).borderRadius,
        artworkRadius: style.borderRadius,
        square: style.width === style.height,
        inside: frame.left >= bounds.left - 1 && frame.right <= bounds.right + 1,
      };
    });
    expect(geometry, theme).toMatchObject({outerRadius:'0px',square:true,inside:true});
    if (theme === 'retro') expect(geometry.artworkRadius).toBe('0px');
  }
});
