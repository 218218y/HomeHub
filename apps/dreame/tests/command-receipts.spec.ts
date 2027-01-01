import { expect, test } from '@playwright/test';
import { demoMaps } from '../apps/web/src/demo';
import { emptySnapshot } from '../packages/api-contracts';
import { device, mockBridge } from './support/dreame-page';

test('live faults show short explanations and offer help, with a fallback for unfamiliar codes', async ({ page }) => {
  const device = { id: 'fault-robot', name: 'Robot', model: 'test-model', firmware: '1.0' };
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      close() {}
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'test-only',
        devices: [device],
        snapshot: {
          ...emptySnapshot,
          device,
          connection: 'online',
          phase: 'error',
          warning: 12,
          faults: [
            { code: 12, meaning: 12 },
            { code: 114, meaning: 114 },
            { code: 999, meaning: 999 },
          ],
        },
      },
    }),
  );
  await page.goto('/');
  await expect(page.locator('.fault-banner').filter({ hasText: 'קוד תקלה' })).toHaveCount(0);
  await expect(page.locator('.fault-banner[data-note]')).toContainText('השטיפה הסתיימה');
  await expect(page.locator('.fault-banner[data-note]').getByRole('button')).toHaveCount(0);
  await page.getByRole('button', { name: 'פירוט ופתרון · המברשת הראשית תקועה', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('הסירו שיער או חוטים');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'פירוט ופתרון · הקוד לא מזוהה עבור השואב', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('הקוד לא מזוהה');
});

test('mop water controls skip null wetness and normal receipts dismiss while a rejection stays visible', async ({
  page,
}) => {
  const device = { id: 'water-robot', name: 'Robot', model: 'test-model', firmware: '1.0' };
  let wetness: number | null = null;
  let reject = false;
  await page.clock.install();
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      close() {}
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'test-only',
        devices: [device],
        snapshot: {
          ...emptySnapshot,
          device,
          connection: 'online',
          phase: 'docked',
          wetness,
          water: wetness == null ? 'medium' : null,
          waterLevels: ['low', 'medium', 'high'],
        },
      },
    }),
  );
  await page.route('**/api/v1/commands', async route => {
    expect(route.request().postDataJSON().command).toEqual(
      wetness == null ? { kind: 'water', value: 'high' } : { kind: 'wetness', value: 22 },
    );
    await route.fulfill(
      reject ? { status: 422 } : { json: { id: route.request().postDataJSON().id, status: 'accepted' } },
    );
  });
  // A command the engine refused before it sent anything has no record there.
  await page.route('**/api/v1/commands/*', route => route.fulfill({ status: 404 }));
  await page.goto('/');
  await expect(page.getByLabel('רטיבות מגבים')).toHaveCount(0);
  await page.getByRole('group', { name: 'כמות מים' }).getByRole('button', { name: 'גבוהה' }).click();
  const notice = page.locator('.dreame-notices .operation-toast');
  await expect(notice).toContainText('השואב אישר קבלת פקודה');
  await page.clock.fastForward(5500);
  await expect(notice).toHaveCount(0);

  wetness = 32;
  reject = true;
  await page.reload();
  const selector = page.getByRole('slider', { name: 'רטיבות מגבים' });
  await expect(selector).toHaveValue('32');
  await expect(page.getByLabel('כמות מים')).toHaveCount(0);
  await selector.fill('22');
  await page.getByRole('button', { name: 'שמירה', exact: true }).click();
  await expect(notice).toContainText('השינוי ברטיבות המגבים נדחה');
  await page.clock.fastForward(7000);
  await expect(notice).toContainText('השינוי ברטיבות המגבים נדחה');
  await notice.getByRole('button', { name: 'אישור' }).click();
  await expect(notice).toHaveCount(0);
});

// A refusal says that the service did not accept a write, not that nothing reached the robot.
async function refusedWetness(
  page: import('@playwright/test').Page,
  refusal: { status: number; headers?: Record<string, string> },
  record?: { status: number; json?: unknown },
) {
  const device = { id: 'water-robot', name: 'Robot', model: 'test-model', firmware: '1.0' };
  const lookups: string[] = [];
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      close() {}
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'test-only',
        devices: [device],
        snapshot: {
          ...emptySnapshot,
          device,
          connection: 'online',
          phase: 'docked',
          wetness: 32,
          waterLevels: ['low', 'medium', 'high'],
        },
      },
    }),
  );
  await page.route('**/api/v1/commands', route => route.fulfill({ ...refusal, json: { reason: 'mapHoldConflict' } }));
  await page.route('**/api/v1/commands/*', route => {
    const url = route.request().url();
    lookups.push(url);
    // The record is of the command that was asked about.
    const id = new URL(url).pathname.split('/').pop();
    return route.fulfill(
      record ? { ...record, json: record.json && { ...(record.json as object), id } } : { status: 404 },
    );
  });
  await page.goto('/');
  await page.getByRole('slider', { name: 'רטיבות מגבים' }).fill('22');
  await page.getByRole('button', { name: 'שמירה', exact: true }).click();
  return { lookups, notice: page.locator('.dreame-notices .operation-toast') };
}

test('a refusal the service marked as sent-to-nothing is shown at once, without asking for a receipt', async ({
  page,
}) => {
  const { lookups, notice } = await refusedWetness(page, { status: 409, headers: { 'X-HomeHub-Dispatch': 'none' } });
  await expect(notice).toContainText('לא ניתן לבצע את הפעולה תחת האזור הזמני');
  expect(lookups).toEqual([]);
});

test('an unmarked refusal is checked against the record of the command before it is called a rejection', async ({
  page,
}) => {
  const { lookups, notice } = await refusedWetness(page, { status: 422 }, { status: 404 });
  await expect(notice).toContainText('השינוי ברטיבות המגבים נדחה');
  expect(lookups).toHaveLength(1);
});

test('an unmarked refusal for a command the engine did send is shown by its record, not as a rejection', async ({
  page,
}) => {
  const { notice } = await refusedWetness(page, { status: 422 }, { status: 200, json: { status: 'accepted' } });
  await expect(notice).toContainText('השואב אישר קבלת פקודה');
  await expect(notice).not.toContainText('נדחה');
});

test('an unmarked refusal whose record cannot be read is unknown, never a rejection', async ({ page }) => {
  const { notice } = await refusedWetness(page, { status: 422 }, { status: 503 });
  await expect(notice).toContainText('לא התקבל אישור');
  await expect(notice).not.toContainText('נדחה');
});

test('stop stays available with stale robot data and waits for verification', async ({ page }) => {
  await mockBridge(page, { connection: 'stale', phase: 'cleaning', canCancel: true });
  let reply!: () => void;
  const waiting = new Promise<void>(resolve => {
    reply = resolve;
  });
  await page.route('**/api/v1/commands', async route => {
    const body = route.request().postDataJSON();
    expect(body).toMatchObject({ deviceId: device.id, command: { kind: 'stop' } });
    await waiting;
    await route.fulfill({ json: { id: body.id, status: 'stopUnconfirmed' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Stop and cancel' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Stop requested. Waiting to verify the robot state.')).toBeVisible();
  reply();
  await expect(page.getByText(/yet to confirm that it stopped/)).toBeVisible();
});

test('dock recovery is available without manual drive and requires a verified response', async ({ page }) => {
  await mockBridge(page);
  let attempts = 0;
  await page.route('**/api/v1/drive', route => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { available: false, stopUncertain: true } });
    }
    expect(route.request().postDataJSON()).toEqual({ action: 'recover', device: device.id, dockedAndStopped: true });
    attempts++;
    return attempts === 1 ? route.fulfill({ status: 409 }) : route.fulfill({ json: { state: 'recovered' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const verify = page.getByRole('button', { name: 'Verify the docked robot' });
  await expect(verify).toBeVisible();
  await expect(page.getByRole('button', { name: 'Manual drive' })).toHaveCount(0);
  await verify.click();
  const confirmation = page.getByRole('dialog', { name: 'Verify safety at the dock' });
  const check = confirmation.getByRole('button', { name: 'Check status' });
  const confirm = confirmation.getByRole('checkbox', { name: 'I am with the robot and completed all steps' });
  await expect(check).toBeDisabled();
  await confirm.check();
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  expect(attempts).toBe(0);
  await verify.click();
  await expect(check).toBeDisabled();
  await confirm.check();
  await check.click();
  await expect(
    page.getByText('The robot could not be verified at rest on its dock. The interlock remains active.'),
  ).toBeVisible();
  await expect(verify).toBeVisible();
  await verify.click();
  await confirm.check();
  await check.click();
  await expect(page.getByText('The robot was verified on its dock and the interlock was cleared.')).toBeVisible();
  await expect(verify).toHaveCount(0);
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
  await page.route('**/api/v1/commands/existing-command', route =>
    route.fulfill({
      json: route.request().method() === 'POST' ? { ...record, reviewed: true } : { ...record, observation: 'matches' },
    }),
  );
  await page.goto('/');
  await page.reload();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const journal = page.getByRole('region', { name: 'Operations awaiting verification' });
  await expect(journal.getByText('Schedule cleaning')).toBeVisible();
  await journal.getByRole('button', { name: 'Check receipt' }).click();
  await expect(journal.getByText(/current value matches the request/i)).toBeVisible();
  await expect(journal.getByText(/No acknowledgment/)).toBeVisible();
  await journal.getByRole('button', { name: 'Mark as reviewed' }).click();
  // Once marked it no longer needs checking; it moves to the history with its note.
  await expect(journal.getByText('No operations are awaiting verification.')).toBeVisible();
  await journal.locator('details.journal-history summary').click();
  await expect(journal.locator('details.journal-history').getByText('Reviewed manually')).toBeVisible();
});

for (const language of ['he', 'en'] as const)
  for (const phase of ['docked', 'idle'] as const)
    test(`status leads the map header, the dock action shares its row and manual drive stays by map editing (${language}, ${phase})`, async ({
      page,
    }) => {
      await mockBridge(page, {
        phase,
        battery: 80,
        activeMap: 'main',
        navigationMap: 'main',
        maps: [{ id: 'main', name: 'Main floor', revision: 'layout' }],
      });
      await page.addInitScript(value => localStorage.setItem('dreame.lang', value), language);
      await page.route('**/api/v1/maps/main?*', route =>
        route.fulfill({ json: { ...demoMaps.main, deviceId: device.id, revision: 'layout' } }),
      );
      await page.route('**/api/v1/devices/test-robot/maps/main/view', route => route.fulfill({ json: null }));
      await page.route('**/api/v1/drive', route =>
        route.fulfill({
          json: {
            available: true,
            goToAvailable: true,
            leaveDockAvailable: true,
            navigationPending: false,
            stopUncertain: false,
          },
        }),
      );
      await page.goto('/');
      const map = page.locator('.dashboard .map-canvas');
      await expect(map).toBeVisible();
      const status = page.locator('.dashboard .map-status');
      const chip = status.locator('.control-state');
      const tools = page.locator('.dashboard .drive-header-actions .icon-button');
      // Docked: only the exit tool. Away from the dock: only the home tool.
      await expect(tools).toHaveCount(1);
      await expect(tools).toHaveAccessibleName(
        phase === 'docked'
          ? language === 'he'
            ? 'יציאה מהתחנה'
            : 'Leave the dock'
          : language === 'he'
            ? 'חזרה לעמדת הטעינה'
            : 'Return to charging dock',
      );
      const tool = tools.first();
      const launcher = page.locator('.dashboard .drive-launcher');
      const edit = page.locator('.dashboard .edit-map-button');
      await expect(launcher).toBeVisible();
      await expect(edit).toBeVisible();
      const box = async (locator: typeof status) => (await locator.boundingBox())!;
      const [mapBox, statusBox, chipBox, toolBox, launcherBox, editBox] = [
        await box(map),
        await box(status),
        await box(chip),
        await box(tool),
        await box(launcher),
        await box(edit),
      ];
      // Above the map: the status on the left, the tool to its right, in either language.
      for (const item of [statusBox, toolBox]) expect(item.y + item.height).toBeLessThanOrEqual(mapBox.y + 1);
      expect(statusBox.x + statusBox.width).toBeLessThanOrEqual(toolBox.x + 1);
      // The tool sits on the chip's row, not on the caption's: same vertical centre and same height.
      expect(Math.abs(toolBox.y + toolBox.height / 2 - (chipBox.y + chipBox.height / 2))).toBeLessThanOrEqual(1.5);
      expect(Math.abs(toolBox.height - chipBox.height)).toBeLessThanOrEqual(1.5);
      // Below the map: manual drive stays beside map editing, never in the header.
      for (const item of [launcherBox, editBox]) expect(item.y).toBeGreaterThanOrEqual(mapBox.y + mapBox.height - 1);
      expect(Math.abs(launcherBox.y + launcherBox.height / 2 - (editBox.y + editBox.height / 2))).toBeLessThan(
        editBox.height,
      );
      if (language === 'he') expect(launcherBox.x).toBeGreaterThan(editBox.x);
      else expect(launcherBox.x).toBeLessThan(editBox.x);
    });

test('acknowledged and refused commands are history, not a list of operations to verify', async ({ page }) => {
  await mockBridge(page);
  const records = [
    { id: 'a', status: 'accepted', kind: 'dock', issuedAt: Date.now() - 1000 },
    { id: 'b', status: 'accepted', kind: 'rooms', issuedAt: Date.now() - 2000 },
    { id: 'c', status: 'rejected', kind: 'start', issuedAt: Date.now() - 3000 },
    { id: 'd', status: 'unknown', kind: 'wash', issuedAt: Date.now() - 4000 },
  ];
  await page.route('**/api/v1/commands', route => route.fulfill({ json: records }));
  await page.route('**/api/v1/commands/d', route => route.fulfill({ json: records[3] }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const journal = page.getByRole('region', { name: 'Operations awaiting verification' });
  await expect(journal.getByText('Operations that need checking: 1')).toBeVisible();
  await expect(journal.getByRole('button', { name: 'Check receipt' })).toHaveCount(1);
  await expect(journal.getByRole('button', { name: 'Mark as reviewed' })).toHaveCount(1);
  const history = journal.locator('details.journal-history');
  await expect(history).not.toHaveAttribute('open', '');
  await expect(history.locator('summary')).toContainText('Operation history (3)');
  await journal.getByRole('button', { name: 'Check receipt' }).click();
  await expect(journal.getByText(/status has not changed/i)).toBeVisible();
  await history.locator('summary').click();
  await expect(history.getByRole('button')).toHaveCount(0);
  await expect(history.locator('li')).toHaveCount(3);
});

test('hardware validation captures separate read-only comparisons and exports observations', async ({ page }) => {
  await mockBridge(page);
  let reads = 0;
  await page.route('**/api/v1/diagnostics/hardware', route => {
    expect(route.request().method()).toBe('GET');
    return route.fulfill({
      json: {
        model: 'L20',
        firmware: 'test',
        phase: 'docked',
        engineVersion: 'test',
        observedAt: 1700000000000,
        readMillis: 5,
        routeProbe: {
          cleanRoute: ++reads,
          wetness: 24,
          suctionMax: reads - 1,
          backWashType: 2,
          washInterval: 15,
          aiObstacleMask: reads === 1 ? 8 : 2056,
        },
      },
    });
  });
  await page.route('**/api/v1/commands', route => {
    expect(route.request().method()).toBe('GET');
    return route.fulfill({ json: [] });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Hardware validation' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('group', { name: 'Baseline' }).getByRole('button', { name: 'Read robot values' }).click();
  await expect(dialog.getByText(/CleanRoute 1/)).toBeVisible();
  await expect(dialog.getByText(/SuctionMax 0.*BackWashType 2.*4:23 mid 15/)).toBeVisible();
  await dialog.getByRole('group', { name: 'Comparison' }).getByRole('button', { name: 'Read robot values' }).click();
  await expect(dialog.getByText(/CleanRoute 2/)).toBeVisible();
  await expect(dialog.getByText(/SuctionMax 1.*BackWashType 2.*4:23 mid 15/)).toBeVisible();
  await expect(dialog.getByText(/AI 4:22 8.*LargeParticlesBoost bit 0/)).toBeVisible();
  await expect(dialog.getByText(/AI 4:22 2056.*LargeParticlesBoost bit 1/)).toBeVisible();
  await dialog.getByText('Physical test results').click();
  await dialog.getByLabel('Model, firmware and status read').selectOption('passed');
  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Export diagnostic report' }).click();
  expect((await download).suggestedFilename()).toBe('dreame-hardware-validation.json');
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

test('history displays reported lifetime counters even with no available job records', async ({ page }) => {
  await mockBridge(page);
  await page.route('**/api/v1/history', route => route.fulfill({ json: [] }));
  await page.route('**/api/v1/cleaning-totals', route =>
    route.fulfill({ json: { jobs: 0, minutes: 315, area: null } }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Cleaning history' }).click();
  const totals = page.getByRole('region', { name: 'Lifetime cleaning totals' });
  await expect(totals.getByText('0', { exact: true })).toBeVisible();
  await expect(totals.getByText('5', { exact: true })).toBeVisible();
  await expect(totals.getByText('Total area')).toHaveCount(0);
  await expect(page.getByText('No cleaning history is available')).toBeVisible();
});

for (const [name, difference] of [
  ['behind', -5_000],
  ['ahead of', 90_000],
] as const)
  test(`a command carries the time of a service whose clock is ${name} this computer`, async ({ page }) => {
    const service = () => Date.now() + difference;
    const headers = () => ({ Date: new Date(service()).toUTCString() });
    await mockBridge(page);
    // Every answer of the service comes from its own clock, also of the parts that this test does not use.
    await page.route('**/api/v1/**', route => route.fulfill({ status: 404, headers: headers() }));
    await page.route('**/api/v1/session', route =>
      route.fulfill({
        headers: headers(),
        json: {
          csrf: 'test',
          devices: [device],
          snapshot: { ...emptySnapshot, connection: 'online', phase: 'docked', device },
        },
      }),
    );
    let age: number | undefined;
    await page.route('**/api/v1/commands', route => {
      if (route.request().method() === 'GET') return route.fulfill({ headers: headers(), json: [] });
      const body = route.request().postDataJSON();
      age = service() - body.issuedAt;
      return route.fulfill({ headers: headers(), json: { id: body.id, status: 'verified' } });
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Start cleaning' }).first().click();
    await expect.poll(() => age).toBeDefined();
    // The engine refuses a command from more than three seconds ahead, and the oldest it takes is fifteen.
    expect(age!).toBeGreaterThan(-3_000);
    expect(age!).toBeLessThan(5_000);
  });
