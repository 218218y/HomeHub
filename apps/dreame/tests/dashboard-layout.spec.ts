import { expect, test } from '@playwright/test';
import { zoneFixture } from './support/dreame-page';

test('mobile layout fits and English switches both direction and labels', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'מפת הבית' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'התחל ניקיון' })).toBeInViewport();
  const hasOverflow = () => page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  expect(await hasOverflow()).toBe(false);
  const actions = (await page.locator('.action-group').boundingBox())!;
  const navigation = (await page.locator('.sidebar').boundingBox())!;
  expect(actions.y + actions.height).toBeLessThanOrEqual(navigation.y + 1);
  await page.getByRole('button', { name: 'הגדרות', exact: true }).click();
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await page.getByRole('button', { name: 'Dashboard' }).click();
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  await expect(page.getByRole('heading', { name: 'Home map' })).toBeVisible();
  expect(await hasOverflow()).toBe(false);
  await page.getByRole('button', { name: 'Dock station' }).click();
  await expect(page.getByRole('heading', { name: 'Consumables' })).toBeVisible();
  await page.getByRole('button', { name: 'Cleaning history' }).click();
  await expect(page.getByRole('table')).toBeVisible();
});

test('closing the settings panel leaves cleaning actions accessible', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'כיווץ הגדרות' }).click();
  await expect(page.getByRole('button', { name: 'התחל ניקיון' })).toBeInViewport();
  await page.getByRole('button', { name: 'התחל ניקיון' }).click();
  await expect(page.getByRole('button', { name: 'השהה ניקיון', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'הצג הגדרות ניקיון' }).click();
  await expect(page.getByRole('heading', { name: 'איפה לנקות?' })).toBeVisible();
});

test('desktop dashboard panels share their top and bottom edges', async ({ page }) => {
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1366, height: 768 },
    { width: 1440, height: 930 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto('/');
    await page.evaluate(() => document.fonts.ready);
    const map = (await page.locator('.dashboard > .map-card').boundingBox())!;
    const controls = page.locator('.dashboard > .controls');
    const panel = (await controls.boundingBox())!;
    expect(panel.y).toBeCloseTo(map.y, 0);
    expect(panel.y + panel.height).toBeCloseTo(map.y + map.height, 0);
    const header = (await controls.locator('.scope-header').boundingBox())!;
    const scope = (await controls.locator('.scope-options').boundingBox())!;
    expect(scope.y - header.y - header.height).toBeGreaterThan(0);
    await expect(controls.locator('.action-group')).toBeInViewport({ ratio: 1 });
    expect(await controls.evaluate(element => element.scrollHeight === element.clientHeight)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(viewport.height);
  }
});

test('no card of the control column is squashed when the column is taller than the screen', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 650 });
  // The choices a real robot reports, which fill the column beyond the screen.
  await zoneFixture(page, {
    snapshot: {
      mode: 'both',
      modes: ['sweep', 'mop', 'both', 'sweepThenMop'],
      suction: 'standard',
      suctionLevels: ['quiet', 'standard', 'strong', 'turbo'],
      water: 'medium',
      waterLevels: ['low', 'medium', 'high'],
      wetness: 16,
      route: 'standard',
      routes: ['quick', 'standard', 'intensive', 'slow'],
    },
  });
  await page.goto('/');
  const column = page.locator('.control-body');
  const squashed = () =>
    column.evaluate(element =>
      [...element.children]
        .filter(child => child.getBoundingClientRect().height + 1 < child.scrollHeight)
        .map(child => child.className),
    );
  const toggle = page.getByRole('button', { name: 'Cleaning shortcuts' });
  await expect(toggle).toBeAttached();
  await expect.poll(() => column.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  await expect.poll(squashed).toEqual([]);
  await toggle.click();
  await expect(page.getByRole('button', { name: 'Edit shortcuts' })).toBeVisible();
  await expect.poll(squashed).toEqual([]);
});

test('dashboard control width is keyboard adjustable and survives reload', async ({ page }) => {
  await page.goto('/');
  const panel = page.locator('.controls');
  const before = (await panel.boundingBox())!.width;
  await page.getByRole('separator').press('ArrowRight');
  await expect.poll(async () => (await panel.boundingBox())!.width).toBeGreaterThan(before);
  const after = (await panel.boundingBox())!.width;
  await page.reload();
  await expect.poll(async () => (await panel.boundingBox())!.width).toBe(after);
});
