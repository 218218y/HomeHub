import { expect, test } from '@playwright/test';

// Everything the control dashboard does not need on opening. A static import of
// any of these would silently put it back into the first download.
const deferred =
  /\/(CleaningHistory|Schedules|ObstaclePhotos|RobotSettings|VoiceSettings|CameraDiagnostics|HardwareValidation|NativeShortcutEditor)\.tsx|\/i18n\/en\.ts/;

test('the dashboard opens without the other screens or the unused language', async ({ page }) => {
  const requested: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (deferred.test(path)) requested.push(path.split('/').pop()!);
  });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'התחל ניקיון' })).toBeEnabled();
  await page.waitForLoadState('networkidle');
  expect(requested).toEqual([]);

  await page.getByRole('button', { name: 'תזמון', exact: true }).click();
  await expect.poll(() => requested).toContain('Schedules.tsx');
  await page.getByRole('button', { name: 'הגדרות', exact: true }).click();
  await expect(page.locator('.voice-settings-column')).toContainText('הגדרות');
  await expect.poll(() => requested).toContain('RobotSettings.tsx');
  expect(requested).not.toContain('en.ts');

  await page.locator('.side-language').click();
  await expect(page.getByRole('button', { name: 'Schedules', exact: true })).toBeVisible();
  expect(requested).toContain('en.ts');
});

test('a screen whose file cannot be fetched fails in place and recovers on reload', async ({ page }) => {
  await page.route(/\/Schedules\.tsx/, route => route.fulfill({ status: 404, body: '' }));
  await page.goto('/');
  await page.getByRole('button', { name: 'תזמון', exact: true }).click();
  const failure = page.getByRole('alert').filter({ hasText: 'לא ניתן להציג את החלק הזה' });
  await expect(failure).toBeVisible();

  // The rest of the app is still usable, including starting and stopping work.
  await page.getByRole('button', { name: 'לוח שליטה', exact: true }).click();
  await page.getByRole('button', { name: 'התחל ניקיון' }).click();
  await page.getByRole('button', { name: 'עצירה וביטול', exact: true }).click();
  await expect(page.getByRole('button', { name: 'התחל ניקיון' })).toBeEnabled();

  await page.unroute(/\/Schedules\.tsx/);
  await page.getByRole('button', { name: 'תזמון', exact: true }).click();
  await failure.getByRole('button', { name: 'רענון הדף' }).click();
  await page.getByRole('button', { name: 'תזמון', exact: true }).click();
  await expect(page.locator('.content[data-page="schedules"] .panel').first()).toBeVisible();
  await expect(failure).toHaveCount(0);
});

test('a missing language file keeps readable Hebrew instead of breaking the page', async ({ page }) => {
  await page.route(/\/i18n\/en\.ts/, route => route.fulfill({ status: 404, body: '' }));
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'התחל ניקיון' })).toBeVisible();
  await page.locator('.side-language').click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('button', { name: 'התחל ניקיון' })).toBeVisible();
});
