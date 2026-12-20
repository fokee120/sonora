import { expect, test } from '@playwright/test';

test.use({ serviceWorkers: 'block', viewport: { width: 402, height: 874 } });

test('a saved Liquid Glass preference resets to Default and disappears from Appearance', async ({ page }) => {
  await page.addInitScript(() => {
    const key = 'sonora:appearance:v1';
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({
      style: 'liquid-glass', preset: 'custom', accent: '#bedbff', background: '#10131c',
      customColors: { accent: '#ffcc99', background: '#21150d' }, dim: .5, blur: 8,
    }));
  });
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/account/session') return route.fulfill({ json: {
      profile: { uid: 'appearance-migration-fixture' }, expiresAt: Date.now() + 86_400_000,
    } });
    return route.fulfill({ json: { status: 'ok', unchanged: true, tracks: [], albums: [], artists: [] } });
  });
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-style', 'classic');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'default');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('sonora:appearance:v1')!))).toMatchObject({
    style: 'classic', preset: 'default', accent: '#b8e4cc', background: '#101312',
    customColors: { accent: '#ffcc99', background: '#21150d' }, dim: .5, blur: 8,
  });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Appearance', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Default theme', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Liquid Glass theme', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Spotify theme', exact: true }).click();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-style', 'spotify');
});
