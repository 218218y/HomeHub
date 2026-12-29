import { expect, test } from '@playwright/test';

test.describe('a browser without a saved mode', () => {
  test.use({ storageState: { cookies: [], origins: [] } });
  for (const saved of [null, 'unknown']) {
    test('opens the real vacuum, not the demonstration (' + (saved ?? 'nothing saved') + ')', async ({ page }) => {
      if (saved) await page.addInitScript(value => localStorage.setItem('dreame.mode', value), saved);
      await page.goto('/');
      await expect(page.getByRole('heading', { name: 'מפת הבית' })).toBeVisible();
      await expect(page.locator('.map-label')).toBeVisible();
      await expect(page.locator('.map-label')).not.toHaveText('מצב הדגמה');
      expect(await page.evaluate(() => localStorage.getItem('dreame.mode'))).toBe(saved);
    });
  }
});

test('Hebrew demo switches routes without changing water, and drives the cleaning controls', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.getByRole('heading', { name: 'מפת הבית' })).toBeVisible();
  await expect(page.getByRole('group', { name: 'CleanGenius', exact: true })).toHaveCount(0);
  const metrics = page.getByRole('group', { name: 'נתוני ניקיון' });
  await expect(metrics.getByText('100%')).toBeVisible();
  await expect(metrics.getByText('שטח ניקיון')).toBeVisible();
  await expect(metrics.getByText('משך ניקיון')).toBeVisible();
  // The numbers and the legend stand in one line above and below the map, never on the rooms.
  await expect(page.locator('.map-stage').locator('.metrics, .map-legend')).toHaveCount(0);
  const shown = page.locator('.map-header .metrics .metric');
  await expect(shown).toHaveCount(3);
  const [battery, area, duration] = await Promise.all([0, 1, 2].map(index => shown.nth(index).boundingBox()));
  expect(area!.y).toBe(battery!.y);
  expect(duration!.y).toBe(battery!.y);
  expect(battery!.x).toBeGreaterThan(area!.x);
  expect(area!.x).toBeGreaterThan(duration!.x);
  await expect(page.locator('.map-header .map-status')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Dreame L20 Ultra' })).toHaveCount(0);
  await expect(page.locator('.map-header').getByRole('button', { name: 'מסך מלא' })).toHaveCount(0);
  await expect(page.locator('.map-label')).toHaveText('מצב הדגמה');
  await expect(page.locator('.map-footer time')).toHaveText(/\d\d:\d\d/);
  const sequence = page.getByRole('button', { name: 'שטיפה אחרי שאיבה', exact: true });
  await sequence.click();
  await expect(sequence).toHaveAttribute('aria-pressed', 'true');
  const water = page.getByRole('group', { name: 'כמות מים' }).getByRole('button', { name: 'בינונית' });
  await expect(water).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'יסודית ואיטית', exact: true }).click();
  await expect(page.getByRole('button', { name: 'יסודית ואיטית', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(water).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'התחל ניקיון' }).click();
  await page.getByRole('button', { name: 'מנקה כעת · השהה ניקיון', exact: true }).click();
  await expect(page.getByRole('button', { name: 'המשך ניקיון', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'הניקיון הושהה · המשך ניקיון', exact: true }).click();
  await expect(page.getByRole('button', { name: 'השהה ניקיון', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'עצירה וביטול', exact: true }).click();
  await expect(page.getByRole('button', { name: 'התחל ניקיון' })).toBeEnabled();
});
