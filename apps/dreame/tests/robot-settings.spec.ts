import { expect, test } from '@playwright/test';
import { emptySnapshot } from '../packages/api-contracts';
import type { Snapshot } from '../packages/api-contracts';
import { device, expandRobotSettings, mockBridge, sites } from './support/dreame-page';

test('vacuum route uses reported capabilities and sends only the requested route', async ({ page }) => {
  await mockBridge(page, { mode: 'sweep', modes: ['sweep', 'mop'], route: 'standard', routes: ['standard', 'quick'] });
  const sent: unknown[] = [];
  await page.route('**/api/v1/commands', async route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    const body = route.request().postDataJSON();
    sent.push(body.command);
    return route.fulfill({ json: { id: body.id, status: 'verified' } });
  });
  await page.goto('/');
  const group = page.getByRole('group', { name: 'Vacuum route' });
  await expect(group.getByRole('button')).toHaveCount(2);
  await expect(group.getByRole('button', { name: 'Standard', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await group.getByRole('button', { name: 'Quick', exact: true }).click();
  await expect.poll(() => sent).toEqual([{ kind: 'route', value: 'quick' }]);
});

test('new robot settings show only reported switches and issue typed commands', async ({ page }) => {
  await mockBridge(page, { deviceSettings: { autoDry: false, mopExtend: true, sideReach: null } });
  const sent: unknown[] = [];
  await page.route('**/api/v1/commands', async route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    const body = route.request().postDataJSON();
    sent.push(body.command);
    return route.fulfill({ json: { id: body.id, status: 'verified' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  const drying = page.getByRole('switch', { name: 'Automatic pad drying' });
  await expect(drying).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByRole('switch', { name: 'Mop extension' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('switch', { name: 'Side brush extension' })).toHaveCount(0);
  await drying.click();
  await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind: 'autoDry', value: true } }]);
});

// A busy job without a supported cancellation path must keep the observed
// route visible but read-only, including the selected-state palette.
test('reported vacuum route stays selected and disabled during non-cancellable work', async ({ page }) => {
  await mockBridge(page, {
    mode: 'sweep',
    modes: ['sweep', 'mop'],
    route: 'quick',
    routes: ['standard', 'quick'],
    phase: 'stationBusy',
    workActive: true,
    canCancel: false,
  });
  await page.goto('/');
  const group = page.getByRole('group', { name: 'Vacuum route' });
  const quick = group.getByRole('button', { name: 'Quick', exact: true });
  const root = page.locator('html');
  const toggle = page.locator('.dreame-theme-toggle:visible');
  for (const theme of ['light', 'dark'] as const) {
    if ((await root.getAttribute('data-theme')) !== theme) await toggle.click();
    await expect(root).toHaveAttribute('data-theme', theme);
    await page.mouse.move(0, 0);
    await expect(quick).toBeDisabled();
    await expect(group.getByRole('button', { name: 'Standard', exact: true })).toBeDisabled();
    await expect(quick).toHaveAttribute('aria-pressed', 'true');
    await expect(quick).toHaveCSS('background-color', theme === 'dark' ? 'rgb(42, 61, 53)' : 'rgb(230, 239, 233)');
    await expect(quick).toHaveCSS('color', theme === 'dark' ? 'rgb(180, 200, 189)' : 'rgb(76, 99, 86)');
    await expect(quick).toHaveCSS('box-shadow', /inset/);
    await expect(quick).toHaveCSS('opacity', '1');
  }
});

const extendedSettings = [
  ['collisionAvoidance', 'Collision avoidance'],
  ['floorDirection', 'Floor direction cleaning'],
  ['intensiveCarpet', 'Intensive carpet cleaning'],
  ['gapCleaning', 'Gap cleaning extension'],
  ['mopUnderFurniture', 'Mopping under furniture'],
  ['smartDrying', 'Smart drying'],
  ['fillLight', 'Fill light'],
  ['petFocusedCleaning', 'Pet-focused cleaning'],
] as const;

for (const [kind, label] of extendedSettings) {
  test(`${label} requires reported support and dispatches the exact boolean setting`, async ({ page }) => {
    await mockBridge(page, { deviceSettings: { [kind]: true } });
    const sent: unknown[] = [];
    await page.route('**/api/v1/commands', async route => {
      if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
      const body = route.request().postDataJSON();
      sent.push(body.command);
      return route.fulfill({ json: { id: body.id, status: 'verified' } });
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expandRobotSettings(page);
    const control = page.getByRole('switch', { name: label, exact: true });
    await expect(control).toHaveAttribute('aria-checked', 'true');
    for (const [other, otherLabel] of extendedSettings) {
      if (other !== kind) await expect(page.getByRole('switch', { name: otherLabel, exact: true })).toHaveCount(0);
    }
    await control.click();
    await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind, value: false } }]);
  });
}

test('the robot takes most settings while it works, and only those of the job wait', async ({ page }) => {
  await mockBridge(page, {
    phase: 'cleaning',
    workActive: true,
    canCancel: true,
    deviceSettings: {
      ...Object.fromEntries(extendedSettings.map(([kind]) => [kind, false])),
      customizedCleaning: false,
    },
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  for (const [, label] of extendedSettings) {
    const control = page.getByRole('switch', { name: label, exact: true });
    await expect(control).toHaveAttribute('aria-checked', 'false');
    await expect(control).toBeEnabled();
  }
  await expect(page.getByRole('switch', { name: 'Room-specific cleaning', exact: true })).toBeDisabled();
});

for (const [place, openPage] of Object.entries(sites))
  test(`settings go to a robot in the middle of a shared run, ${place}`, async ({ page }) => {
    await mockBridge(page, {
      phase: 'cleaning',
      workActive: true,
      cleaningJob: true,
      canCancel: true,
      exclusionBusy: true,
      deviceSettings: {
        volume: 40,
        childLock: false,
        autoEmptyMode: 'standard',
        carpetBoost: true,
        carpetSensitivity: 'low',
        mopPressure: 'normal',
      },
    });
    const sent: unknown[] = [];
    let refuse = false;
    // The service keeps no record of a command that it refused.
    await page.route('**/api/v1/commands/*', route => route.fulfill({ status: 404, json: {} }));
    await page.route('**/api/v1/commands', route => {
      if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
      const body = route.request().postDataJSON();
      sent.push(body.command.setting);
      if (refuse) return route.fulfill({ status: 409, json: { reason: 'betweenStages' } });
      return route.fulfill({ json: { id: body.id, status: 'verified' } });
    });
    const view = await openPage(page);
    await view.getByRole('button', { name: 'Settings', exact: true }).click();
    await expandRobotSettings(view);
    await view.getByRole('switch', { name: 'Child lock', exact: true }).click();
    await expect.poll(() => sent).toEqual([{ kind: 'childLock', value: true }]);
    await view.getByRole('combobox', { name: 'Carpet detection sensitivity', exact: true }).selectOption('high');
    await expect.poll(() => sent.at(-1)).toEqual({ kind: 'carpetSensitivity', value: 'high' });
    await view.getByRole('combobox', { name: 'Auto-empty frequency', exact: true }).selectOption('low');
    await expect.poll(() => sent.at(-1)).toEqual({ kind: 'autoEmptyMode', value: 'low' });
    await expect(view.getByRole('combobox', { name: 'Mop pressure', exact: true })).toBeDisabled();
    await expect(view.getByText('Only settings that would change the job itself are locked')).toBeVisible();
    refuse = true;
    await view.getByRole('switch', { name: 'Carpet boost', exact: true }).click();
    await expect(view.getByText('The program is moving on to its next stage.')).toBeVisible();
    expect(sent).toHaveLength(4);
  });

test('a mode says what it does when the mouse rests on it, also while it is locked', async ({ page }) => {
  await mockBridge(page, {
    mode: 'both',
    modes: ['sweep', 'mop', 'both', 'sweepThenMop'],
    phase: 'stationBusy',
    workActive: true,
    canCancel: false,
  });
  await page.goto('/');
  const mode = page.getByRole('button', { name: 'Mop after vacuuming', exact: true });
  await expect(mode).toBeDisabled();
  await expect(mode).toHaveAccessibleDescription(/Vacuums the whole area first/);
  const explanation = page.getByRole('tooltip').filter({ hasText: 'Vacuums the whole area first' });
  await expect(explanation).toBeHidden();
  const box = (await mode.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect(explanation).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(explanation).toBeHidden();
});

for (const [kind, label, initial, selected, value, options] of [
  ['mopPressure', 'Mop pressure', 'light', 'normal', 'normal', ['light', 'normal']],
  ['mopTemperature', 'Mop temperature during cleaning', 'normal', 'warm', 'warm', ['normal', 'warm']],
  ['batteryChargeLimit', 'Battery charge limit', 100, '80', 80, ['80', '90', '100']],
] as const) {
  test(`reported ${kind} sends a single typed choice`, async ({ page }) => {
    await mockBridge(page, { deviceSettings: { [kind]: initial } });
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
    const control = page.getByRole('combobox', { name: label, exact: true });
    await expect(control).toHaveValue(String(initial));
    expect(
      await control.locator('option').evaluateAll(nodes => nodes.map(node => (node as HTMLOptionElement).value)),
    ).toEqual([...options]);
    await control.selectOption(selected);
    await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind, value } }]);
  });
}

test('advanced levels are hidden when unreported, and the mop pressure waits for the end of the cleaning', async ({
  page,
}) => {
  await mockBridge(page, {
    phase: 'cleaning',
    workActive: true,
    canCancel: true,
    deviceSettings: { mopPressure: 'normal', mopTemperature: null, batteryChargeLimit: 90 },
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  await expect(page.getByRole('combobox', { name: 'Mop pressure', exact: true })).toBeDisabled();
  await expect(page.getByRole('combobox', { name: 'Battery charge limit', exact: true })).toBeEnabled();
  await expect(page.getByRole('combobox', { name: 'Mop temperature during cleaning', exact: true })).toHaveCount(0);
});

test('vacuum route does not manufacture unsupported options', async ({ page }) => {
  await mockBridge(page, { mode: 'sweep', routes: [] });
  await page.goto('/');
  await expect(page.getByText('Vacuum route selection has not been detected')).toBeVisible();
  await expect(page.getByRole('group', { name: 'Vacuum route' })).toHaveCount(0);
});

test('SettingsChanged is displayed as an action-required warning', async ({ page }) => {
  await page.clock.install();
  await mockBridge(page, { mode: 'mop', route: 'standard', routes: ['standard', 'intensive'] });
  await page.route('**/api/v1/commands', route =>
    route.fulfill({
      json: { id: route.request().postDataJSON().id, status: 'settingsChanged' },
    }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Intensive', exact: true }).click();
  const warning = page.getByText(/another setting also changed|another change|other setting/i);
  await expect(warning).toBeVisible();
  await page.clock.fastForward(6000);
  await expect(warning).toBeVisible();
});

for (const [kind, label, model, firmware, other] of [
  ['drainRobotWater', 'Empty robot water tank', 'dreame.vacuum.r2253w', '4.3.6_1639', 'Clean base station'],
  ['cleanStation', 'Clean base station', 'dreame.vacuum.r2416c', '4.3.9_1771', 'Empty robot water tank'],
] as const) {
  test(`native maintenance ${kind} is explicit and never replaces work`, async ({ page }) => {
    await mockBridge(page, { device: { ...device, model, firmware }, stationMaintenance: [{ kind, available: true }] });
    const sent: unknown[] = [];
    await page.route('**/api/v1/commands', async route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: [] });
      const body = route.request().postDataJSON();
      expect(body.interrupt).toBeUndefined();
      sent.push(body.command);
      await route.fulfill({ json: { id: body.id, status: 'accepted' } });
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const panel = page.getByRole('region', { name: 'Water system and dock maintenance' });
    const action = panel.getByRole('button', { name: label, exact: true });
    await expect(action).toBeEnabled();
    await expect(panel.getByRole('button', { name: other, exact: true })).toHaveCount(0);
    await action.click();
    const dialog = page.getByRole('dialog', { name: 'Start this maintenance operation?' });
    await expect(dialog).toBeVisible();
    expect(sent).toEqual([]);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).last().click();
    expect(sent).toEqual([]);
    await action.click();
    await dialog.getByRole('button', { name: 'Start', exact: true }).click();
    await expect.poll(() => sent).toEqual([{ kind }]);
    await expect(dialog).toHaveCount(0);
    await page.getByRole('button', { name: 'Dock station', exact: true }).click();
    await expect(
      page
        .getByRole('region', { name: 'Water system and dock maintenance' })
        .getByRole('button', { name: label, exact: true }),
    ).toBeVisible();
  });
}

test('locate robot sends one sound-only command and reports acknowledgement', async ({ page }) => {
  await mockBridge(page, { deviceSettings: { volume: 55 } });
  const sent: unknown[] = [];
  await page.route('**/api/v1/commands', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    const body = route.request().postDataJSON();
    sent.push(body.command);
    return route.fulfill({ json: { id: body.id, status: 'accepted' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  await page.getByRole('button', { name: 'Locate robot', exact: true }).click();
  await expect.poll(() => sent).toEqual([{ kind: 'locate' }]);
  await expect(page.getByText('The robot acknowledged the command', { exact: true })).toBeVisible();
});

for (const [name, partial, hidden] of [
  ['no speaker report', { deviceSettings: {} }, true],
  ['active cleaning', { phase: 'cleaning', workActive: true, deviceSettings: { volume: 55 } }, false],
  ['coordinated lock', { exclusionBusy: true, deviceSettings: { volume: 55 } }, false],
] as const) {
  test(`locate robot respects ${name}`, async ({ page }) => {
    await mockBridge(page, partial);
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expandRobotSettings(page);
    const control = page.getByRole('button', { name: 'Locate robot', exact: true });
    if (hidden) await expect(control).toHaveCount(0);
    else await expect(control).toBeDisabled();
  });
}

test('special maximum suction is distinct from the stored regular fan level', async ({ page }) => {
  const reported: Snapshot = {
    ...emptySnapshot,
    device,
    connection: 'online',
    phase: 'docked',
    mode: 'sweep',
    modes: ['sweep', 'mop'],
    suction: 'standard',
    suctionLevels: ['quiet', 'standard', 'strong', 'turbo'],
    maximumSuctionActive: true,
    maximumSuctionAvailable: true,
  };
  await mockBridge(page, reported);
  const sent: unknown[] = [];
  await page.route('**/api/v1/commands', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    const body = route.request().postDataJSON();
    sent.push(body.command);
    return route.fulfill({ json: { id: body.id, status: 'verified' } });
  });
  await page.goto('/');
  const group = page.getByRole('group', { name: 'Suction power', exact: true });
  const normal = group.getByRole('button', { name: 'Standard', exact: true });
  const maximum = group.getByRole('button', { name: 'Max+', exact: true });
  await expect(maximum).toHaveAttribute('aria-pressed', 'true');
  await expect(normal).toHaveAttribute('aria-pressed', 'false');
  await normal.click();
  await expect.poll(() => sent).toEqual([{ kind: 'suction', value: 'standard' }]);
  const publish = (value: Snapshot) =>
    page.evaluate(
      next =>
        window.dispatchEvent(
          new MessageEvent('mock-drive-snapshot', {
            data: JSON.stringify(next),
          }),
        ),
      value,
    );
  await publish({ ...reported, maximumSuctionActive: false });
  await expect(normal).toHaveAttribute('aria-pressed', 'true');
  await maximum.click();
  await expect
    .poll(() => sent)
    .toEqual([
      { kind: 'suction', value: 'standard' },
      { kind: 'suction', value: 'maximum' },
    ]);
  await publish({ ...reported, maximumSuctionActive: null, maximumSuctionAvailable: false });
  await expect(maximum).toHaveCount(0);
});
