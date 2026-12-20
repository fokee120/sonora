import { expect, test, type Page } from '@playwright/test';
import { wave } from './fixtures/bridge-media';

test.use({ viewport: { width: 402, height: 874 }, serviceWorkers: 'block' });

const tracks = [
  { id: 'ytm:abcdefghijk', sourceId: 'abcdefghijk', source: 'ytmusic', title: 'Outgoing tone', artist: 'Fixture', duration: 7 },
  { id: 'ytm:lmnopqrstuv', sourceId: 'lmnopqrstuv', source: 'ytmusic', title: 'Incoming tone', artist: 'Fixture', duration: 7 },
];

test.beforeEach(async ({ page }) => {
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/account/session') return route.fulfill({ json: {
      profile: { uid: 'crossfade-fixture' }, expiresAt: Date.now() + 86_400_000,
    } });
    return route.fulfill({ json: { status: 'ok', unchanged: true, tracks: [], albums: [], artists: [] } });
  });
});

async function openPlayback(page: Page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Playback', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Playback', level: 1 })).toBeVisible();
}

test('the Crossfade switch reveals the duration and remembers it when turned off', async ({ page }) => {
  await page.goto('/');
  await openPlayback(page);
  const toggle = page.getByRole('switch', { name: 'Crossfade' });
  const slider = page.getByRole('slider', { name: 'Crossfade duration' });
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(slider).toHaveCount(0);
  await toggle.click();
  await expect(slider).toHaveAttribute('aria-valuetext', '5 seconds');
  await slider.press('End');
  await expect(slider).toHaveAttribute('aria-valuetext', '24 seconds');
  await toggle.click();
  await expect(slider).toHaveCount(0);
  await page.reload();
  await openPlayback(page);
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await expect(slider).toHaveValue('24');
  await page.reload();
  await openPlayback(page);
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(slider).toHaveValue('24');
});

async function installProbe(page: Page, rejectSecondPlay = false, seconds = 3) {
  await page.addInitScript(({ rejectSecondPlay, seconds }) => {
    localStorage.setItem('sonora:crossfade:v1', JSON.stringify({ enabled: true, seconds }));
    const media = new Set<HTMLMediaElement>();
    const ramps: { value: number; seconds: number }[] = [];
    const gains = new WeakMap<AudioParam, GainNode>();
    const channels = new Map<number, AnalyserNode>();
    const samples: { progress: number; outgoing: number; incoming: number }[] = [];
    const buffer = new Float32Array(512);
    const rms = (analyser: AnalyserNode) => {
      analyser.getFloatTimeDomainData(buffer);
      return Math.sqrt(buffer.reduce((sum, sample) => sum + sample * sample, 0) / buffer.length);
    };
    const createSource = AudioContext.prototype.createMediaElementSource;
    const createGain = BaseAudioContext.prototype.createGain;
    const ramp = AudioParam.prototype.linearRampToValueAtTime;
    AudioContext.prototype.createMediaElementSource = function (element) {
      media.add(element);
      return createSource.call(this, element);
    };
    BaseAudioContext.prototype.createGain = function () {
      const gain = createGain.call(this);
      gains.set(gain.gain, gain);
      return gain;
    };
    AudioParam.prototype.linearRampToValueAtTime = function (value, end) {
      const gain = gains.get(this);
      if (gain) {
        const context = gain.context;
        const start = context.currentTime;
        ramps.push({ value, seconds: end - start });
        const analyser = context.createAnalyser();
        analyser.fftSize = buffer.length;
        gain.connect(analyser);
        channels.set(value, analyser);
        const outgoing = channels.get(0), incoming = channels.get(1);
        if (value === 1 && outgoing && incoming) {
          const timer = setInterval(() => {
            const progress = (context.currentTime - start) / ramps[0].seconds;
            samples.push({ progress, outgoing: rms(outgoing), incoming: rms(incoming) });
            if (progress >= 1.1) clearInterval(timer);
          }, 35);
        }
      }
      return ramp.call(this, value, end);
    };
    const play = HTMLMediaElement.prototype.play;
    let rejected = 0;
    HTMLMediaElement.prototype.play = function () {
      if (rejectSecondPlay && !rejected && media.has(this) && this.src.includes('lmnopqrstuv')) {
        rejected++;
        return Promise.reject(new DOMException('Fixture blocked staged playback', 'NotAllowedError'));
      }
      return play.call(this);
    };
    (window as any).endOutgoingTone = () => {
      const audio = [...media].find(element => element.src.includes('abcdefghijk'));
      if (!audio) throw new Error('Outgoing tone was not playing');
      const progress = samples.at(-1)?.progress ?? 0;
      audio.dispatchEvent(new Event('ended'));
      return { progress, released: audio.paused && !audio.hasAttribute('src') };
    };
    (window as any).crossfadeProbe = () => ({
      ramps, rejected, samples,
      playing: [...media].filter(element => !element.paused && !element.ended).map(element => element.src),
    });
  }, { rejectSecondPlay, seconds });
}

async function startMusic(page: Page, trackLength = 7) {
  await page.route('**/api/ytmusic/stream/**', route => route.fulfill({
    body: wave(trackLength, new URL(route.request().url()).pathname.endsWith('abcdefghijk') ? 440 : 660),
    contentType: 'audio/wav',
  }));
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  await expect.poll(() => page.evaluate(async () => {
    const path = '/src/lib/serverConnection.ts';
    return (await import(path)).isServerOnline();
  })).toBe(true);
  if (page.context().browser()?.browserType().name() === 'webkit' && process.platform === 'win32') {
    const decodesFixture = await page.evaluate(() => new Promise<boolean>(resolve => {
      const audio = new Audio('/api/ytmusic/stream/abcdefghijk');
      const finish = (supported: boolean) => {
        clearTimeout(timer);
        audio.onloadedmetadata = audio.onerror = null;
        audio.removeAttribute('src');
        audio.load();
        resolve(supported);
      };
      const timer = setTimeout(() => finish(false), 2000);
      audio.onloadedmetadata = () => finish(true);
      audio.onerror = () => finish(false);
      audio.preload = 'metadata';
    }));
    test.skip(!decodesFixture, 'This Windows WebKit build cannot decode the audio fixture.');
  }
  await page.evaluate(async tracks => {
    const path = '/src/lib/audio/PlayerEngine.ts';
    const { playerEngine } = await import(path);
    const button = document.createElement('button');
    button.textContent = 'Start crossfade fixture';
    button.style.cssText = 'position:fixed;top:50%;left:15px;z-index:10000;background:#000;color:white';
    button.onclick = () => { button.remove(); void playerEngine.playTrack(tracks[0], tracks); };
    document.body.append(button);
  }, tracks.map(track => ({ ...track, duration: trackLength })));
  await page.getByRole('button', { name: 'Start crossfade fixture' }).click();
  await expect(page.getByRole('button', { name: 'Open player for Outgoing tone' })).toBeVisible();
}

test('automatic advance keeps both songs playing with opposing gain ramps and releases the old song on pause', async ({ page }) => {
  await installProbe(page);
  await startMusic(page);
  await expect(page.getByRole('button', { name: 'Open player for Incoming tone' })).toBeVisible({ timeout: 10_000 });
  const overlap = await page.evaluate(() => (window as any).crossfadeProbe());
  expect(overlap.playing).toHaveLength(2);
  expect(overlap.ramps.map((ramp: { value: number }) => ramp.value)).toEqual([0, 1]);
  expect(overlap.ramps[0].seconds).toBeGreaterThan(2.25);
  expect(overlap.ramps[1].seconds).toBeCloseTo(overlap.ramps[0].seconds / 2, 1);
  await page.locator('#bottom-player-bar').getByRole('button', { name: 'Pause' }).click();
  expect(await page.evaluate(() => (window as any).crossfadeProbe().playing)).toHaveLength(0);
  await page.locator('#bottom-player-bar').getByRole('button', { name: 'Play', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).crossfadeProbe().playing)).toHaveLength(1);
});

test('when the staged song is blocked, normal advance starts it once the current song ends', async ({ page }) => {
  await installProbe(page, true);
  await startMusic(page);
  await expect.poll(() => page.evaluate(() => (window as any).crossfadeProbe().rejected)).toBe(1);
  await expect(page.getByRole('button', { name: 'Open player for Outgoing tone' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open player for Incoming tone' })).toBeVisible({ timeout: 10_000 });
  expect(await page.evaluate(() => (window as any).crossfadeProbe().ramps)).toHaveLength(0);
});

test('a long setting lets a short song play before beginning its shorter fade', async ({ page }) => {
  await installProbe(page, false, 24);
  await startMusic(page);
  await expect(page.getByRole('button', { name: 'Open player for Incoming tone' })).toBeVisible({ timeout: 10_000 });
  const overlap = await page.evaluate(() => (window as any).crossfadeProbe());
  expect(overlap.playing).toHaveLength(2);
  expect(overlap.ramps[0].seconds).toBeGreaterThan(2.8);
  expect(overlap.ramps[0].seconds).toBeLessThanOrEqual(3.5);
  expect(overlap.ramps[1].seconds).toBeCloseTo(overlap.ramps[0].seconds / 2, 1);
});


type FadeSample = { progress: number; outgoing: number; incoming: number };

const recordedSamples = (page: Page): Promise<FadeSample[]> => page.evaluate(() => (window as any).crossfadeProbe().samples);

for (const duration of [1, 4, 24]) {
  test('the ' + duration + 's setting brings the incoming song to full gain halfway through', async ({ page }) => {
    const trackLength = Math.max(7, duration * 2 + 1);
    test.setTimeout(Math.max(30_000, (trackLength + 15) * 1000));
    await installProbe(page, false, duration);
    await startMusic(page, trackLength);
    await expect.poll(async () => (await recordedSamples(page)).at(-1)?.progress ?? 0, { timeout: (trackLength + 5) * 1000 })
      .toBeGreaterThan(1);
    const samples = await recordedSamples(page);
    const near = (target: number) => samples.reduce((closest, sample) =>
      Math.abs(sample.progress - target) < Math.abs(closest.progress - target) ? sample : closest);
    const start = near(.08), quarter = near(.25), middle = near(.53), end = near(1.02);
    expect(start.outgoing).toBeGreaterThan(.12);
    expect(start.incoming).toBeLessThan(.06);
    expect(quarter.incoming).toBeGreaterThan(.055);
    expect(quarter.incoming).toBeLessThan(.12);
    expect(middle.outgoing).toBeGreaterThan(.055);
    expect(middle.outgoing).toBeLessThan(.115);
    expect(middle.incoming).toBeGreaterThan(.15);
    expect(end.outgoing).toBeLessThan(.025);
    expect(end.incoming).toBeCloseTo(middle.incoming, 2);
    const ramps = await page.evaluate(() => (window as any).crossfadeProbe().ramps);
    expect(ramps[0].seconds).toBeGreaterThan(duration - .45);
    expect(ramps[0].seconds).toBeLessThanOrEqual(duration);
    expect(ramps[1].seconds).toBeCloseTo(ramps[0].seconds / 2, 1);
  });
}

test('an early end of the outgoing file does not jump the incoming song to full volume', async ({ page }) => {
  await installProbe(page);
  await startMusic(page);
  await expect.poll(async () => (await recordedSamples(page)).at(-1)?.progress ?? 0, { timeout: 10_000 })
    .toBeGreaterThan(.16);
  const end = await page.evaluate(() => (window as any).endOutgoingTone());
  expect(end.released).toBe(true);
  expect(end.progress).toBeLessThan(.35);
  const checkpoint = end.progress + .08;
  await expect.poll(async () => (await recordedSamples(page)).at(-1)?.progress ?? 0).toBeGreaterThan(checkpoint);
  const samples = await recordedSamples(page);
  const afterEnd = samples.find(sample => sample.progress > checkpoint)!;
  expect(afterEnd.incoming).toBeGreaterThan(.045);
  expect(afterEnd.incoming).toBeLessThan(.15);
  await expect.poll(async () => (await recordedSamples(page)).at(-1)?.incoming ?? 0).toBeGreaterThan(.15);
});
