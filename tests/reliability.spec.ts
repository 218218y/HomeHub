import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { emptySnapshot } from '../packages/api-contracts';
import type { Snapshot } from '../packages/api-contracts';
import { demoMaps } from '../apps/web/src/demo';

const device = { id: 'test-robot', name: 'Test robot', model: 'L20', firmware: 'test' };

async function mockBridge(page: Page, snapshot: Partial<Snapshot> = {}) {
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    localStorage.setItem('dreame.lang', 'en');
    window.EventSource = class { close() {} } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route => route.fulfill({ json: {
    csrf: 'test', devices: [device], snapshot: { ...emptySnapshot, connection: 'online', phase: 'docked', device, ...snapshot },
  } }));
}

test('stop stays available with stale robot data and waits for verification', async ({ page }) => {
  await mockBridge(page, { connection: 'stale', phase: 'cleaning', canCancel: true });
  let reply!: () => void;
  const waiting = new Promise<void>(resolve => { reply = resolve; });
  await page.route('**/api/v1/commands', async route => {
    const body = route.request().postDataJSON();
    expect(body).toMatchObject({ deviceId: device.id, command: { kind: 'stop' } });
    await waiting;
    await route.fulfill({ json: { id: body.id, status: 'stopUnconfirmed' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Stop and cancel' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Stop and cancel' }).click();
  await expect(page.getByText('Stop requested. Waiting to verify the robot state.')).toBeVisible();
  reply();
  await expect(page.getByText(/yet to confirm that it stopped/)).toBeVisible();
});

test('an open but silent stream loses freshness without cloud polling', async ({ page }) => {
  await page.clock.install();
  await mockBridge(page);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Start cleaning' })).toBeEnabled();
  await page.clock.fastForward(37_000);
  await expect(page.getByText('Local service disconnected').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start cleaning' })).toBeDisabled();
});

test('unverified receipts are available after reloading and can be checked', async ({ page }) => {
  await mockBridge(page);
  const record = { id: 'existing-command', status: 'unknown', kind: 'scheduleAdd', issuedAt: Date.now() };
  await page.route('**/api/v1/commands', route => route.fulfill({ json: [record] }));
  await page.route('**/api/v1/commands/existing-command', route => route.fulfill({ json: { ...record, status: 'verified' } }));
  await page.goto('/');
  await page.reload();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const journal = page.getByRole('region', { name: 'Operations awaiting verification' });
  await expect(journal.getByText('Schedule cleaning')).toBeVisible();
  await journal.getByRole('button', { name: 'Check receipt' }).click();
  await expect(journal.getByRole('status')).toHaveText(/verified/i);
});

test('failed map preference saves survive a reload and retry the newer rotation', async ({ page }) => {
  await mockBridge(page, { activeMap: '1', maps: [{ id: '1', name: 'Main', revision: 'a' }] });
  await page.route('**/api/v1/maps/1', route => route.fulfill({ json: { ...demoMaps.main, id: '1', revision: 'a', rotation: 0 } }));
  let fail = true;
  let remote = { zoom: 1, rotation: 0, offset: [0, 0] };
  await page.route('**/api/v1/devices/test-robot/maps/1/view', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: remote });
    if (fail) return route.fulfill({ status: 500 });
    remote = route.request().postDataJSON();
    return route.fulfill({ json: remote });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Rotate clockwise' }).click();
  await expect(page.getByRole('button', { name: /Map view could not be saved/ })).toBeVisible();
  await page.reload();
  await expect(page.locator('.orientation')).toContainText('90°');
  const retry = page.getByRole('button', { name: /Map view could not be saved/ });
  await expect(retry).toBeVisible();
  fail = false;
  await retry.click();
  await expect.poll(() => remote.rotation).toBe(90);
});

test('history read failure can be retried and remains distinct from an empty history', async ({ page }) => {
  await mockBridge(page);
  let fails = true;
  await page.route('**/api/v1/history', route => route.fulfill(fails ? { status: 502 } : { json: [] }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Cleaning history' }).click();
  await expect(page.getByText('Could not load cleaning history.')).toBeVisible();
  fails = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByText('No cleaning history is available')).toBeVisible();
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

test('a saved room group restores selection and passes before a separate start action', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'חדרים', exact: true }).click();
  await page.getByRole('button', { name: 'סלון', exact: true }).click();
  await page.getByRole('button', { name: 'פינת אוכל', exact: true }).click();
  await page.getByRole('button', { name: /סבבים/ }).click();
  await page.getByRole('button', { name: 'קבוצות חדרים שמורות' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('שם הקבוצה').fill('ערב');
  await dialog.getByRole('button', { name: 'שמירה' }).click();
  await page.reload();
  await page.getByRole('button', { name: 'חדרים', exact: true }).click();
  await page.getByRole('button', { name: 'קבוצות חדרים שמורות' }).click();
  await dialog.getByRole('button', { name: 'ערב', exact: true }).click();
  await expect(page.getByRole('button', { name: /סלון/ }).filter({ hasText: 'סלון' }).first()).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'התחל ניקיון', exact: true })).toBeEnabled();
});

test('SettingsChanged is displayed as an action-required warning', async ({ page }) => {
  await page.clock.install();
  await mockBridge(page, { mode: 'mop', route: 'standard', routes: ['standard', 'intensive'] });
  await page.route('**/api/v1/commands', route => route.fulfill({
    json: { id: route.request().postDataJSON().id, status: 'settingsChanged' },
  }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Intensive', exact: true }).click();
  const warning = page.getByText(/another setting also changed|another change|other setting/i);
  await expect(warning).toBeVisible();
  await page.clock.fastForward(6000);
  await expect(warning).toBeVisible();
});
