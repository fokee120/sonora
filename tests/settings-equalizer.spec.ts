import { test, expect, type Page } from '@playwright/test';
import { wave } from './fixtures/bridge-media';

test.use({ viewport: { width: 402, height: 874 }, hasTouch: true, reducedMotion: 'reduce', serviceWorkers: 'block' });

async function openSettings(page: Page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Settings pages' })).toBeVisible();
}

async function swipeBack(page: Page, during?: () => Promise<void>, cancel = false) {
  const pane = (await page.locator('#main-content-scroll').boundingBox())!;
  const touchscreen = await page.context().newCDPSession(page);
  const x = pane.x + 15;
  const y = pane.y + 175;
  try {
    await touchscreen.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (const offset of [12, 42, 92, 135]) {
      await touchscreen.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + offset, y }] });
    }
    await during?.();
    await touchscreen.send('Input.dispatchTouchEvent', { type: cancel ? 'touchCancel' : 'touchEnd', touchPoints: [] });
  } finally {
    await touchscreen.detach();
  }
}

test.beforeEach(async ({ page }) => {
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/account/session') {
      return route.fulfill({ json: { profile: { uid: 'equalizer-fixture', displayName: 'Tester' }, expiresAt: Date.now() + 86_400_000 } });
    }
    if (path.startsWith('/api/ytmusic/stream/')) return route.fulfill({ body: wave(50), contentType: 'audio/wav' });
    if (path === '/api/ytmusic/search') {
      return route.fulfill({ json: { songs: [{ videoId: 'abcdefghijk', title: 'Mixer tone', artist: 'Test artist', durationSeconds: 50 }] } });
    }
    return route.fulfill({ json: { status: 'ok', unchanged: true, songs: [], tracks: [], artists: [], albums: [] } });
  });
});

test('settings pages, nested Downloads, and the settings menu swipe back one step at a time', async ({ page }) => {
  await page.goto('/');
  await openSettings(page);
  const menu = page.getByRole('navigation', { name: 'Settings pages' });
  await expect(menu.getByRole('button')).toHaveText(['General', 'Playback', 'Appearance', 'Experimental']);
  for (const title of ['General', 'Playback', 'Appearance', 'Experimental']) {
    await menu.getByRole('button', { name: title, exact: true }).tap();
    await expect(page.getByRole('heading', { name: title, level: 1, exact: true })).toBeVisible();
    await expect(menu).toHaveCount(0);
    await swipeBack(page);
    await expect(menu).toBeVisible();
  }
  await menu.getByRole('button', { name: 'General', exact: true }).tap();
  await page.locator('#settings-view').getByRole('button', { name: 'Downloads', exact: true }).tap();
  await expect(page.locator('#downloads-view')).toBeVisible();
  await swipeBack(page);
  await expect(page.getByRole('heading', { name: 'General', level: 1 })).toBeVisible();
  await swipeBack(page);
  await expect(menu).toBeVisible();
  await swipeBack(page);
  await expect(page.locator('#home-view')).toBeVisible();
});

test('the Settings menu is revealed live and reused after an interrupted back swipe', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/');
  await openSettings(page);
  const menu = page.locator('.settings-menu');
  const original = (await menu.elementHandle())!;
  await menu.getByRole('button', { name: 'General', exact: true }).tap();
  await expect(page.getByRole('heading', { name: 'General', level: 1 })).toBeVisible();
  const behind = page.locator('main.detail-pane[aria-hidden="true"]');
  await expect(behind).toHaveAttribute('inert', '');
  await expect(behind).toHaveCSS('visibility', 'hidden');

  const inspectPreview = async () => {
    await expect(behind).toHaveClass(/gesture-preview/);
    await expect(behind).toHaveCSS('visibility', 'visible');
    await expect(behind).toHaveCSS('clip-path', /^inset\(0px [1-9]/);
    await expect(behind.locator('.settings-menu')).toContainText('Playback');
    await expect(page.getByRole('navigation', { name: 'Settings pages' })).toHaveCount(0);
  };
  await swipeBack(page, inspectPreview, true);
  await expect(behind).toHaveCSS('visibility', 'hidden');
  await expect(page.getByRole('heading', { name: 'General', level: 1 })).toBeVisible();
  await swipeBack(page, async () => {
    await inspectPreview();
    await page.screenshot({ path: testInfo.outputPath('settings-during-swipe.png') });
  });
  await expect(page.getByRole('navigation', { name: 'Settings pages' })).toBeVisible();
  expect(await original.evaluate(element => element === document.querySelector('.settings-menu'))).toBe(true);
});

test('Settings slides from the right and the bottom controls move out and return', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/');
  const nav = page.locator('#mobile-bottom-nav');
  await nav.getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByRole('searchbox').fill('Mixer tone');
  await page.getByText('Mixer tone', { exact: true }).click();
  await page.evaluate(async () => {
    const path = '/src/lib/db.ts';
    const { dbService } = await import(path);
    await dbService.savePlaylist({ id: 'motion-test', title: 'Motion test', trackIds: ['ytm:abcdefghijk'], createdAt: 1, updatedAt: 1 });
    window.dispatchEvent(new Event('sonora:playlist-offline-changed'));
  });
  await nav.getByRole('button', { name: 'Home', exact: true }).click();
  const mini = page.locator('#bottom-player-bar');
  const home = page.getByRole('button', { name: 'Settings', exact: true });
  const settings = page.getByRole('navigation', { name: 'Settings pages' });
  const navTop = async () => (await nav.boundingBox())!.y;
  const miniTop = async () => (await mini.boundingBox())!.y;

  // Sample both moving axes before the transition completes, then let it settle normally.
  const sample = (button: ReturnType<Page['getByRole']>) => button.evaluate(async element => {
    (element as HTMLButtonElement).click();
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const pane = document.querySelector<HTMLElement>('#main-content-scroll')!;
    const animation = pane.getAnimations().find(animation => animation.effect instanceof KeyframeEffect
      && animation.effect.getKeyframes()[0].transform !== undefined);
    const collapsing = document.querySelector('.dock-reveal[data-collapsed="true"]')?.getAnimations().some(
      animation => animation instanceof CSSTransition && animation.transitionProperty === 'grid-template-rows',
    );
    for (const motion of document.querySelector('.dock-reveal')!.getAnimations({ subtree: true })) {
      if (motion instanceof CSSTransition && ['grid-template-rows', 'padding-bottom'].includes(motion.transitionProperty)) {
        motion.currentTime = 135;
      }
    }
    return {
      start: (animation?.effect as KeyframeEffect | undefined)?.getKeyframes()[0].transform,
      navTop: document.querySelector('#mobile-bottom-nav')!.getBoundingClientRect().top,
      miniTop: document.querySelector('#bottom-player-bar')!.getBoundingClientRect().top,
      collapsing,
    };
  });

  await expect(mini).toBeVisible();
  const initialMini = await miniTop();
  const initialNav = await navTop();
  const opening = await sample(home);
  expect(opening.start).toBe('translateX(100%)');
  expect(opening.collapsing).toBe(true);
  expect(opening.miniTop).toBeGreaterThan(initialMini);
  expect(opening.navTop).toBeGreaterThan(initialNav);
  expect(opening.miniTop).toBeLessThan(874);
  await expect(mini).toBeHidden();
  await expect(nav).toBeHidden();

  for (const name of ['General', 'Appearance']) {
    expect((await sample(settings.getByRole('button', { name }))).start).toBe('translateX(100%)');
    await expect(page.getByRole('heading', { name, exact: true })).toBeInViewport();
    expect((await sample(page.getByRole('button', { name: 'Back to Settings' }))).start).toBe('translateX(-100%)');
    await expect(settings).toBeInViewport();
  }
  const closing = await sample(page.getByRole('button', { name: 'Back to Home' }));
  expect(closing.start).toBe('translateX(-100%)');
  expect(closing.miniTop).toBeGreaterThan(initialMini);
  await expect.poll(miniTop).toBeCloseTo(initialMini, 0);
  await expect.poll(navTop).toBeCloseTo(initialNav, 0);

  await nav.getByRole('button', { name: 'Library' }).click();
  const playlist = page.locator('#library-view').getByRole('button', { name: /^Motion test Playlist/ });
  const hidingNav = await sample(playlist);
  expect(hidingNav.collapsing).toBe(true);
  expect(hidingNav.navTop).toBeGreaterThan(initialNav);
  await expect(nav).toBeHidden();
  await expect(mini).toBeInViewport();

  await sample(page.locator('#playlist-detail-view').getByRole('button', { name: 'Back', exact: true }));
  await expect.poll(navTop).toBeCloseTo(initialNav, 0);
  await expect(mini).toBeInViewport();
});

test('opt-in mixer filters the actual stream, bypasses the filters, and remembers adjustments', async ({ page }) => {
  await page.addInitScript(() => {
    const prototype = AudioContext.prototype;
    const originalSource = prototype.createMediaElementSource;
    const originalGain = prototype.createGain;
    const probe = { attached: 0, analyser: null as AnalyserNode | null };
    (window as any).__equalizerProbe = probe;
    prototype.createMediaElementSource = function (element) {
      probe.attached++;
      return originalSource.call(this, element);
    };
    prototype.createGain = function () {
      const gain = originalGain.call(this);
      const analyser = this.createAnalyser();
      gain.connect(analyser);
      probe.analyser = analyser;
      return gain;
    };
  });

  await page.goto('/');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Search', exact: true }).tap();
  await page.getByRole('searchbox').fill('Mixer tone');
  await page.getByText('Mixer tone', { exact: true }).click();
  const playingTime = () => page.evaluate(async () => {
    const path = '/src/lib/audio/PlayerEngine.ts';
    const state = (await import(path)).playerEngine.getState();
    return state.isPlaying ? state.currentTime : 0;
  });
  await expect.poll(playingTime).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as any).__equalizerProbe.attached)).toBe(0);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Home', exact: true }).tap();
  await openSettings(page);
  await page.getByRole('button', { name: 'Playback', exact: true }).tap();

  const toggle = page.getByRole('switch', { name: 'Equalizer' });
  const mid = page.getByRole('slider', { name: '400 Hz' });
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(mid).toBeDisabled();
  await toggle.tap();

  const signal = () => page.evaluate(() => {
    const analyser = (window as any).__equalizerProbe.analyser as AnalyserNode | null;
    if (!analyser) return 0;
    const data = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(data);
    return Math.sqrt(data.reduce((sum, value) => sum + value * value, 0) / data.length);
  });
  await expect.poll(signal).toBeGreaterThan(.10);
  await mid.press('Home');
  await expect(mid).toHaveValue('-12');
  await expect.poll(signal).toBeLessThan(.074);
  await expect.poll(signal).toBeGreaterThan(.01);
  const before = await playingTime();
  await toggle.tap();
  await expect.poll(signal).toBeGreaterThan(.10);
  await expect.poll(playingTime).toBeGreaterThan(before);
  await toggle.tap();
  await page.getByRole('slider', { name: 'Preamp' }).press('ArrowLeft');
  await page.reload();
  await openSettings(page);
  await page.getByRole('button', { name: 'Playback', exact: true }).tap();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(mid).toHaveValue('-12');
  await expect(page.getByRole('slider', { name: 'Preamp' })).toHaveValue('-1');
  await page.getByRole('button', { name: 'Bass boost', exact: true }).tap();
  await expect(page.getByRole('slider', { name: '60 Hz' })).toHaveValue('6');
  await page.getByRole('button', { name: 'Reset', exact: true }).tap();
  await expect(page.getByRole('slider', { name: '60 Hz' })).toHaveValue('0');
  await expect(page.getByRole('slider', { name: 'Preamp' })).toHaveValue('0');
  for (const width of [320, 402, 1280]) {
    await page.setViewportSize({width, height: 874});
    expect(await page.locator('#settings-view').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
});
