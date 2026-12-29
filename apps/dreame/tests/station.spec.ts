import { expect, test } from '@playwright/test';
import { emptySnapshot } from '../packages/api-contracts';
import type { Snapshot } from '../packages/api-contracts';
import { demoMaps } from '../apps/web/src/demo';
import { device, expandRobotSettings, mockBridge } from './support/dreame-page';

test('dashboard can pause, resume and cancel station work and replace drying after confirmation', async ({ page }) => {
  await page.goto('/');
  const controls = page.locator('.dashboard .controls');
  await controls.getByRole('button', { name: 'שטיפת מגבים', exact: true }).click();
  const status = page.locator('.map-status .control-state');
  await expect(status).toHaveText('המגבים נשטפים');
  await controls.getByRole('button', { name: 'השהה ניקיון' }).click();
  await expect(status).toHaveText('שטיפת המגבים הושהתה');
  await controls.getByRole('button', { name: 'המשך ניקיון' }).click();
  await expect(status).toHaveText('המגבים נשטפים');
  await controls.getByRole('button', { name: 'עצירה וביטול' }).click();
  await page.getByRole('button', { name: 'השאר את הפעולה הקיימת' }).click();
  await expect(status).toHaveText('המגבים נשטפים');
  await controls.getByRole('button', { name: 'עצירה וביטול' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'עצירה וביטול' }).click();
  await expect(controls.getByRole('button', { name: 'התחל ניקיון', exact: true })).toBeEnabled();
  await controls.getByRole('button', { name: 'ייבוש מגבים', exact: true }).click();
  await expect(controls.getByRole('button', { name: 'עצירת ייבוש', exact: true })).toHaveAttribute(
    'data-active-action',
    'true',
  );
  await expect(status).toHaveText('המגבים מתייבשים');
  await controls.getByRole('button', { name: 'התחל ניקיון חדש', exact: true }).click();
  await page.getByRole('button', { name: 'בטל את הפעולה והמשך' }).click();
  await expect(status).toHaveText('מנקה כעת');
  await controls.getByRole('button', { name: 'שטיפה אחרי שאיבה', exact: true }).click();
  await page.getByRole('button', { name: 'בטל את הפעולה והמשך' }).click();
  await expect(controls.getByRole('button', { name: 'שטיפה אחרי שאיבה', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(controls.getByRole('button', { name: 'התחל ניקיון', exact: true })).toBeEnabled();
});

test('starting rooms during pad drying waits for the dock to be free', async ({ page }) => {
  const floor = { id: 'main', name: 'Main floor', revision: 'v1' };
  const snapshot: Snapshot = {
    ...emptySnapshot,
    device,
    connection: 'online',
    activeMap: floor.id,
    maps: [floor],
    phase: 'stationBusy',
    stationStatus: 'stationDrying',
    station: ['stopDry'],
    workActive: true,
    cleaningJob: false,
    canCancel: true,
    mode: 'sweep',
  };
  await mockBridge(page, snapshot);
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({ json: { ...demoMaps.main, deviceId: device.id, revision: floor.revision } }),
  );
  const sent: unknown[] = [];
  await page.route('**/api/v1/commands', route => {
    const { id, interrupt, command } = route.request().postDataJSON();
    expect(interrupt).toBeUndefined();
    sent.push(command);
    return route.fulfill({ json: { id, status: 'verified' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Rooms', exact: true }).click();
  await page.locator('[data-room-shape="1"]').click();
  await page.getByRole('button', { name: 'Start new cleaning', exact: true }).click();
  await page.getByRole('button', { name: 'Stop drying and start cleaning' }).click();
  await expect.poll(() => sent).toEqual([{ kind: 'stopDry' }]);
  await page.evaluate(
    value => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(value) })),
    { ...snapshot, phase: 'docked', stationStatus: 'stationIdle', station: [], workActive: false, canCancel: false },
  );
  await expect
    .poll(() => sent)
    .toEqual([
      { kind: 'stopDry' },
      expect.objectContaining({ kind: 'rooms', rooms: [1], mapId: 'main', revision: 'v1' }),
    ]);
});

test('maintenance resets only the confirmed counter and history shows each job path', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'תחנת עגינה', exact: true }).click();
  const sensors = page.locator('.life').filter({ hasText: 'חיישנים' });
  await expect(sensors).toContainText('8 שעות נותרו');
  await expect(page.locator('.life').filter({ hasText: 'יוני כסף' })).toContainText('65%');
  await page.getByRole('button', { name: 'איפוס מונה · חיישנים' }).click();
  const confirm = page.getByRole('dialog');
  await expect(confirm).toContainText('חיישנים');
  await confirm.getByRole('button', { name: 'איפוס מונה', exact: true }).click();
  await expect(sensors).toContainText('100%');
  await expect(page.locator('.life').filter({ hasText: 'יוני כסף' })).toContainText('65%');
  await page.getByRole('button', { name: 'היסטוריית ניקיון', exact: true }).click();
  const jobs = page.getByRole('button', { name: /הצגת הניקיון/ });
  await jobs.first().click();
  await expect(page.getByRole('heading', { name: 'מפת הניקיון' })).toBeVisible();
  const path = page.locator('.history-map .clean-path');
  const first = await path.getAttribute('d');
  await jobs.nth(1).click();
  await expect(path).toBeVisible();
  await expect(path).not.toHaveAttribute('d', first!);
});

test('station maintenance is unavailable while busy or not reported by the engine', async ({ page }) => {
  await mockBridge(page, {
    phase: 'stationBusy',
    workActive: true,
    canCancel: false,
    stationStatus: 'stationDrainingWater',
    stationMaintenance: [{ kind: 'drainRobotWater', available: false }],
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Water system and dock maintenance' });
  await expect(panel.getByRole('button', { name: 'Empty robot water tank' })).toBeDisabled();
  await expect(panel.getByRole('status')).toHaveText('Draining water');
  await page.getByRole('button', { name: 'Dock station', exact: true }).click();
  await expect(panel.getByRole('status')).toHaveText('Draining water');
  await expect(panel.getByRole('button', { name: 'Empty robot water tank' })).toBeDisabled();
  await page.evaluate(
    snapshot => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(snapshot) })),
    { ...emptySnapshot, connection: 'online', phase: 'docked', device, stationMaintenance: [] },
  );
  await expect(panel).toHaveCount(0);
});

test('a cleaning that washes its pads at the station is paused and continued with the same button', async ({
  page,
}) => {
  const washing: Partial<Snapshot> = {
    phase: 'stationBusy',
    workActive: true,
    canCancel: true,
    cleaningJob: true,
    jobControl: 'pause',
    station: ['stopWash'],
    stationStatus: 'stationWashing',
  };
  await mockBridge(page, washing);
  const sent: string[] = [];
  await page.route('**/api/v1/commands', async route => {
    const { id, command } = route.request().postDataJSON();
    sent.push(command.kind);
    await route.fulfill({ json: { id, status: 'verified' } });
  });
  await page.goto('/');
  const controls = page.getByRole('region', { name: 'Cleaning settings' });
  await controls.getByRole('button', { name: 'Pause cleaning', exact: true }).click();
  await expect.poll(() => sent).toEqual(['pause']);
  await expect(page.getByRole('button', { name: 'Pause pad washing' })).toHaveCount(0);
  await expect(controls.getByRole('button', { name: 'Stop and cancel' })).toBeVisible();
  await page.evaluate(
    snapshot => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(snapshot) })),
    {
      ...emptySnapshot,
      connection: 'online',
      device,
      ...washing,
      jobControl: 'resume',
      station: ['wash'],
      stationStatus: 'stationPaused',
    },
  );
  await controls.getByRole('button', { name: 'Resume cleaning', exact: true }).click();
  await expect.poll(() => sent).toEqual(['pause', 'resume']);
});

test('station service during cleaning never sends a task replacement', async ({ page }) => {
  await mockBridge(page, {
    phase: 'cleaning',
    workActive: true,
    canCancel: true,
    station: ['wash', 'empty'],
    stationAfterCancel: ['wash', 'empty', 'dry'],
  });
  const sent: string[] = [];
  await page.route('**/api/v1/commands', async route => {
    const body = route.request().postDataJSON();
    expect(body.interrupt).toBeUndefined();
    sent.push(body.command.kind);
    await route.fulfill({ json: { id: body.id, status: 'accepted' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Wash pads and continue cleaning', exact: true }).click();
  await expect.poll(() => sent).toEqual(['wash']);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: 'Empty dust and continue cleaning', exact: true }).click();
  await expect.poll(() => sent).toEqual(['wash', 'empty']);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('a legacy bridge offering station service only after cancellation cannot cancel cleaning', async ({ page }) => {
  await mockBridge(page, {
    phase: 'cleaning',
    workActive: true,
    canCancel: true,
    station: [],
    stationAfterCancel: ['wash', 'empty'],
  });
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Wash pads|Empty dust/ })).toHaveCount(0);
});

test('manual drying duration sends a single setting and wash frequency is read-only', async ({ page }) => {
  await mockBridge(page, {
    deviceSettings: {
      autoDry: true,
      smartDrying: false,
      silentDrying: false,
      dryingTime: 3,
      selfClean: true,
      washFrequency: { method: 'area', interval: 15 },
    },
  });
  const sent: unknown[] = [];
  await page.route('**/api/v1/commands', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    const body = route.request().postDataJSON();
    sent.push(body.command);
    return route.fulfill({ json: { id: body.id, status: 'verified' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  const control = page.getByRole('combobox', { name: 'Pad drying duration', exact: true });
  await expect(control).toBeEnabled();
  await expect(control.locator('option')).toHaveCount(3);
  await expect(page.getByText('By area · 15 m²', { exact: true })).toBeVisible();
  await control.selectOption('4');
  await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind: 'dryingTime', value: 4 } }]);
});

test('the dock shares washing, manual drying and emptying controls with settings', async ({ page }) => {
  await mockBridge(page, {
    deviceSettings: {
      autoDry: true,
      smartDrying: null,
      storedDryingTime: 4,
      dryingTime: 4,
      selfClean: true,
      mopWashLevel: 'daily',
      autoEmptyMode: 'high',
    },
  });
  const sent: unknown[] = [];
  await page.route('**/api/v1/commands', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    const body = route.request().postDataJSON();
    sent.push(body.command);
    return route.fulfill({ json: { id: body.id, status: 'verified' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Dock station', exact: true }).click();
  const dock = page.getByRole('region', { name: 'Dock settings' });
  await expect(dock.locator('[data-settings-group]')).toHaveCount(3);
  await expect(dock.locator('[aria-label="Smart drying"]')).toHaveCount(0);
  await expect(dock.locator('[data-settings-group="emptying"]')).toHaveCount(1);
  await expect(dock.getByRole('combobox', { name: 'Station mop wash level', exact: true })).toHaveValue('daily');
  await dock.locator('[data-settings-group="drying"] button.robot-settings-group-toggle').click();
  const hours = dock.getByRole('combobox', { name: 'Pad drying duration', exact: true });
  await expect(hours).toHaveValue('4');
  await hours.selectOption('3');
  await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind: 'dryingTime', value: 3 } }]);
});

test('pad drying fills a bar by its reported percentage on the main and station pages', async ({ page }) => {
  await mockBridge(page, { phase: 'stationBusy', stationStatus: 'stationDrying', dryingProgress: 42 });
  await page.goto('/');
  const card = page.getByRole('region', { name: 'Drying progress', exact: true });
  const bar = card.getByRole('progressbar', { name: 'Drying progress' });
  // The part that is still to come must be visibly empty, not only named by the number.
  const share = () =>
    bar.evaluate(track => {
      const fill = track.firstElementChild!;
      return {
        filled: Math.round((fill.getBoundingClientRect().width / track.getBoundingClientRect().width) * 100),
        height: fill.getBoundingClientRect().height,
        distinct: getComputedStyle(fill).backgroundColor !== getComputedStyle(track).backgroundColor,
      };
    });
  for (const open of [async () => {}, () => page.getByRole('button', { name: 'Dock station', exact: true }).click()]) {
    await open();
    await expect(card).toContainText('42%');
    await expect(bar).toHaveAttribute('aria-valuenow', '42');
    await expect.poll(share).toEqual({ filled: 42, height: 8, distinct: true });
  }
  const publish = (patch: Partial<Snapshot>) =>
    page.evaluate(
      value => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(value) })),
      {
        ...emptySnapshot,
        connection: 'online',
        device,
        phase: 'stationBusy',
        stationStatus: 'stationDrying',
        ...patch,
      } satisfies Snapshot,
    );
  await publish({ dryingProgress: 60, dryingEstimate: { percent: 60, minutesLeft: 72 } });
  await expect(card.locator('.cleaning-ring')).toHaveText('60%');
  await expect(card).toContainText('About 1:12 hours left');
  // The robot sent no percentage: the time since the drying began tells about as much.
  await publish({ dryingEstimate: { percent: 75, minutesLeft: 45 } });
  await expect(card.locator('.cleaning-ring')).toHaveText('~75%');
  await expect(card).toContainText('About 45 minutes left');
  await expect.poll(async () => (await share()).filled).toBe(75);
  await publish({ dryingEstimate: { percent: 99, minutesLeft: 0 } });
  await expect(card).toContainText('About to finish');
  // Nothing is known: the state of the station stands alone, without an empty bar.
  await publish({ dryingProgress: null, dryingEstimate: null });
  await expect(card).toHaveCount(0);
  await expect(page.locator('.station-layout')).toContainText('Drying pads');
  await publish({ phase: 'docked', stationStatus: 'stationIdle', dryingProgress: 42 });
  await expect(card).toHaveCount(0);
});
