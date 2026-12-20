import { writeFile } from 'node:fs/promises';
import { test, expect, type Locator } from '@playwright/test';

test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Baghdad', hasTouch: true });

const tracks = ['After the Rain', 'Blue Hour', 'Soft Focus', 'Red Room', 'Low Tide', 'Still Here', 'An eighth station'].map((title, i) => ({
  id: 'recap-story-' + i,
  title,
  artist: ['Mira Vale', 'Eli North', 'Noor Lake'][i % 3],
  artistId: 'artist-fixture-' + (i % 3),
  artworkUrl: '/qa-cover-' + i + '.svg',
  album: 'Night sessions',
  duration: 180,
  cloudKey: '',
}));

async function captureImage(preview: Locator, path: string) {
  const result = await preview.evaluate(async (image: HTMLImageElement) => {
    await image.decode();
    const response = await fetch(image.src);
    const blob = await response.blob();
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
    return { width: image.naturalWidth, height: image.naturalHeight, data };
  });
  expect([result.width, result.height]).toEqual([1080, 1920]);
  await writeFile(path, Buffer.from(result.data.split(',')[1], 'base64'));
}

test('recap story shares actual rankings, both designs and a custom After Dark color', async ({ page }, info) => {
  await page.clock.setFixedTime(new Date('2026-11-21T02:00:00Z'));
  await page.addInitScript(() => {
    const written: string[] = [];
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (value, x, y, maxWidth) {
      if (this.canvas.width === 1080 && this.canvas.height === 1920) written.push(value);
      return fillText.call(this, value, x, y, maxWidth);
    };
    Object.assign(window, { storyText: written });
    Object.defineProperty(navigator, 'canShare', { value: ({ files }: ShareData) => files?.[0]?.type === 'image/png' });
    Object.defineProperty(navigator, 'share', { value: async ({ files }: ShareData) => {
      document.body.dataset.sharedFile = files?.[0]?.name;
    } });
  });
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/account/session') return route.fulfill({ json: {
      profile: { uid: 'recap-story-fixture', displayName: 'Google Name' }, expiresAt: Date.parse('2027-01-01T00:00:00Z'),
    } });
    if (path === '/api/account/profile/recap-story-fixture') return route.fulfill({ json: { name: 'enzo' } });
    if (path.startsWith('/api/ytmusic/browse/artist-fixture-')) return route.fulfill({ json: {
      browseId: path.split('/').at(-1), kind: 'artist', artworkUrl: '/qa-portrait-' + path.at(-1) + '.svg', songs: [], albums: [],
    } });
    return route.fulfill({ json: { status: 'ok', unchanged: true, songs: [], tracks: [], artists: [], albums: [] } });
  });
  await page.route('**/qa-*.svg', route => {
    const path = new URL(route.request().url()).pathname;
    const index = Number(path.at(-5));
    const color = ['#f28850', '#668dc2', '#ae88c5', '#ca233e', '#5a9b94', '#8c8d7c', '#123456'][index];
    const shape = path.includes('portrait')
      ? '<circle cx="100" cy="78" r="33" fill="#f7c9a6"/><ellipse cx="100" cy="185" rx="70" ry="60" fill="#1f2941"/>'
      : '<circle cx="140" cy="58" r="26" fill="#ffca82"/><path d="M0 170L51 95l41 30 28-22 80 60v37H0z" fill="#16263b"/>';
    return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><rect width="200" height="200" fill="' + color + '"/>' + shape + '</svg>' });
  });

  await page.goto('/');
  await page.getByRole('button', { name: /Listening Recap/ }).click();
  await page.getByRole('button', { name: 'My recap' }).click();
  await page.evaluate(async tracks => {
    const dbPath = '/src/lib/db.ts';
    const { dbService, getDB } = await import(dbPath);
    await dbService.saveTracks(tracks);
    await dbService.setSetting("weekly-recap-notice:v1:recap-story-fixture", Date.parse("2026-11-23T00:00:00Z"));
    const db = await getDB();
    for (const [index, track] of tracks.entries()) {
      for (const [period, stamp] of [['weekly', '2026-11-19T12:00:00Z'], ['daily', '2026-11-21T01:00:00Z']]) {
        for (let i = 0; i < 7 - index; i++) {
          await db.put('history', { id: period + '-' + index + '-' + i, playedAt: Date.parse(stamp) + i, trackId: track.id, track });
        }
      }
    }
    window.dispatchEvent(new Event('sonora:history-changed'));
  }, tracks);
  const notice = page.getByRole('dialog', { name: 'Your weekly recap is ready' });
  if (await notice.isVisible()) await notice.getByRole('button', { name: 'See my week' }).click();
  await page.getByRole('button', { name: 'Share weekly recap' }).click();
  const dialog = page.getByRole('dialog', { name: 'Share recap' });
  const preview = dialog.getByRole('img');
  const texts = () => page.evaluate(() => (window as unknown as { storyText: string[] }).storyText);
  await expect.poll(texts).toContain('enzo’s weekly recap');
  await captureImage(preview, info.outputPath('after-dark.png'));
  const first = await preview.getAttribute('src');
  const imagePixel = (preview: Locator) => preview.evaluate(async (image: HTMLImageElement) => {
    await image.decode();
    const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d')!;
    ctx.drawImage(image, 0, 0, 270, 480);
    return Array.from(ctx.getImageData(240, 70, 1, 1).data);
  });
  const originalPixel = await imagePixel(preview);
  await dialog.getByLabel('After Dark color').fill('#43c995');
  await expect(preview).not.toHaveAttribute('src', first!);
  expect(await imagePixel(preview)).not.toEqual(originalPixel);
  await captureImage(preview, info.outputPath('after-dark-custom.png'));
  await dialog.getByRole('button', { name: 'Aero Radio' }).click();
  await expect(dialog.getByLabel('After Dark color')).toHaveCount(0);
  await expect(preview).toHaveAttribute('alt', 'Aero Radio weekly recap story');
  await captureImage(preview, info.outputPath('aero-radio.png'));
  await page.screenshot({ path: info.outputPath('mobile-share-dialog.png') });

  const printed = await texts();
  expect(printed).toEqual(expect.arrayContaining([
    'Top artists', 'Mira Vale', '12 plays', 'Eli North', '9 plays', 'Noor Lake', '7 plays',
    'Top songs', ...tracks.slice(0, 6).map(track => track.title), '7 repeats', '2 repeats',
  ]));
  expect(printed).not.toContain(tracks[6].title);
  expect(printed).not.toContain('28 plays');
  await dialog.getByRole('button', { name: 'Share photo' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-shared-file', 'sonora-weekly-recap.png');
  await dialog.getByRole('button', { name: 'Close recap preview' }).click();
  await page.getByRole('button', { name: 'Share daily recap' }).click();
  await expect(dialog.getByRole('img')).toHaveAttribute('alt', 'After Dark daily recap story');
  await expect.poll(texts).toContain('enzo’s daily recap');
});
