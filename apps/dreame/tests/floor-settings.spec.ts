import { expect, test } from '@playwright/test';
import { demoMaps } from '../apps/web/src/demo';
import { emptySnapshot } from '../packages/api-contracts';
import type { Snapshot } from '../packages/api-contracts';
import { device, expandRobotSettings, mockBridge } from './support/dreame-page';

test('mop extension frequency sends a semantic value only when supported and idle', async ({ page }) => {
  const state: Snapshot = {
    ...emptySnapshot,
    connection: 'online',
    phase: 'docked',
    device,
    deviceSettings: { mopExtend: true, mopExtendFrequency: 'standard' },
  };
  await mockBridge(page, state);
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
  const frequency = page.getByRole('combobox', { name: 'Mop extension frequency' });
  await expect(frequency).toHaveValue('standard');
  await expect(frequency.locator('option')).toHaveCount(3);
  await frequency.selectOption('high');
  await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind: 'mopExtendFrequency', value: 'high' } }]);
});

for (const [name, partial, visible] of [
  ['disabled extension', { deviceSettings: { mopExtend: false, mopExtendFrequency: 'high' } }, false],
  ['unreported frequency', { deviceSettings: { mopExtend: true } }, false],
  [
    'active cleaning',
    {
      phase: 'cleaning',
      workActive: true,
      canCancel: true,
      deviceSettings: { mopExtend: true, mopExtendFrequency: 'intelligent' },
    },
    true,
  ],
] as const) {
  test(`mop extension frequency respects ${name}`, async ({ page }) => {
    await mockBridge(page, partial);
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expandRobotSettings(page);
    const frequency = page.getByRole('combobox', { name: 'Mop extension frequency' });
    if (visible) {
      await expect(frequency).toHaveValue('intelligent');
      await expect(frequency).toBeDisabled();
    } else await expect(frequency).toHaveCount(0);
  });
}

test('carpet sensitivity selects a semantic level when carpet boost is enabled', async ({ page }) => {
  await mockBridge(page, { deviceSettings: { carpetBoost: true, carpetSensitivity: 'medium' } });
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
  const control = page.getByRole('combobox', { name: 'Carpet detection sensitivity', exact: true });
  await expect(control).toHaveValue('medium');
  await expect(control.locator('option')).toHaveCount(3);
  await control.selectOption('high');
  await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind: 'carpetSensitivity', value: 'high' } }]);
});

for (const [kind, label] of [
  ['cleanCarpetsFirst', 'Clean carpets first'],
  ['sideBrushCarpetRotate', 'Side brush rotation on carpets'],
] as const) {
  test(`${label} sends one explicit boolean setting`, async ({ page }) => {
    await mockBridge(page, { deviceSettings: { [kind]: false } });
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
    const control = page.getByRole('switch', { name: label, exact: true });
    await expect(control).toHaveAttribute('aria-checked', 'false');
    await control.click();
    await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind, value: true } }]);
  });
}

for (const [name, partial, visible] of [
  ['unreported or unavailable', { deviceSettings: { cleanCarpetsFirst: null } }, false],
  [
    'busy cleaning',
    {
      phase: 'cleaning',
      workActive: true,
      canCancel: true,
      deviceSettings: { cleanCarpetsFirst: true, sideBrushCarpetRotate: false },
    },
    true,
  ],
] as const) {
  test(`advanced carpet switches respect ${name}`, async ({ page }) => {
    await mockBridge(page, partial);
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expandRobotSettings(page);
    for (const label of ['Clean carpets first', 'Side brush rotation on carpets']) {
      const control = page.getByRole('switch', { name: label, exact: true });
      if (visible) await expect(control).toBeDisabled();
      else await expect(control).toHaveCount(0);
    }
  });
}

for (const [kind, label] of [
  ['autoMountMop', 'Automatic mop mounting'],
  ['autoAddDetergent', 'Automatic detergent addition'],
  ['moppingWithDetergent', 'Detergent for floor mopping'],
] as const) {
  test(`${label} sends a single boolean setting`, async ({ page }) => {
    await mockBridge(page, { deviceSettings: { carpetStrategy: 'adaptive', [kind]: false } });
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
    const control = page.getByRole('switch', { name: label, exact: true });
    await expect(control).toHaveAttribute('aria-checked', 'false');
    await control.click();
    await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind, value: true } }]);
  });
}

test('separate detergent controls distinguish the station and floor settings', async ({ page }) => {
  await mockBridge(page, { deviceSettings: { autoAddDetergent: true, moppingWithDetergent: false } });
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
  const station = page.getByRole('switch', { name: 'Detergent for mop washing', exact: true });
  const floor = page.getByRole('switch', { name: 'Detergent for floor mopping', exact: true });
  await expect(station).toHaveAttribute('aria-checked', 'true');
  await expect(floor).toHaveAttribute('aria-checked', 'false');
  await floor.click();
  await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind: 'moppingWithDetergent', value: true } }]);
});

test('carpet strategy sends a single semantic choice and locks mounting during removal', async ({ page }) => {
  await mockBridge(page, { deviceSettings: { carpetStrategy: 'removeMop', autoMountMop: true } });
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
  const strategy = page.getByRole('combobox', { name: 'Carpet cleaning strategy', exact: true });
  await expect(strategy).toHaveValue('removeMop');
  await expect(strategy.locator('option')).toHaveCount(3);
  await expect(page.getByRole('switch', { name: 'Automatic mop mounting', exact: true })).toBeDisabled();
  await expect(
    page.getByText('Choose a carpet strategy that does not remove pads before disabling automatic mounting.'),
  ).toBeVisible();
  await strategy.selectOption('adaptive');
  await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind: 'carpetStrategy', value: 'adaptive' } }]);
});

test('carpet strategy does not offer pad removal with automatic mounting disabled', async ({ page }) => {
  await mockBridge(page, { deviceSettings: { carpetStrategy: 'adaptive', autoMountMop: false } });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  const strategy = page.getByRole('combobox', { name: 'Carpet cleaning strategy', exact: true });
  await expect(strategy).toHaveValue('adaptive');
  await expect(strategy.locator('option')).toHaveCount(2);
  await expect(strategy.locator('option[value="removeMop"]')).toHaveCount(0);
  await expect(page.getByRole('switch', { name: 'Automatic mop mounting', exact: true })).toBeEnabled();
});

for (const [name, partial, visible] of [
  [
    'unreported settings',
    { deviceSettings: { carpetStrategy: null, autoMountMop: null, autoAddDetergent: null } },
    false,
  ],
  [
    'busy robot',
    {
      phase: 'cleaning',
      workActive: true,
      canCancel: true,
      deviceSettings: { carpetStrategy: 'adaptive', autoMountMop: true, autoAddDetergent: true },
    },
    true,
  ],
] as const) {
  test(`carpet and detergent settings respect ${name}`, async ({ page }) => {
    await mockBridge(page, partial);
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expandRobotSettings(page);
    for (const control of [
      page.getByRole('combobox', { name: 'Carpet cleaning strategy', exact: true }),
      page.getByRole('switch', { name: 'Automatic mop mounting', exact: true }),
      page.getByRole('switch', { name: 'Automatic detergent addition', exact: true }),
    ]) {
      if (visible) await expect(control).toBeDisabled();
      else await expect(control).toHaveCount(0);
    }
  });
}

const secondCleaningSettings = [
  ['autoRecleaning', 'Automatic recleaning'],
  ['autoRewashing', 'Automatic mop rewashing'],
] as const;

const repeatCleaningFloor = { id: 'main', name: 'Main floor', revision: 'repeat-cleaning-map' };

for (const [key, label] of secondCleaningSettings) {
  test(`${key} submits a semantic mode without changing the other setting`, async ({ page }) => {
    await mockBridge(page, {
      activeMap: repeatCleaningFloor.id,
      navigationMap: repeatCleaningFloor.id,
      maps: [repeatCleaningFloor],
      deviceSettings: { [key]: 'deepMode' },
    });
    await page.route('**/api/v1/maps/main?*', route =>
      route.fulfill({
        json: {
          ...demoMaps.main,
          revision: repeatCleaningFloor.revision,
          deviceId: device.id,
        },
      }),
    );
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
    await expect(control).toHaveValue('deepMode');
    await expect(control.locator('option')).toHaveCount(3);
    for (const [other, otherLabel] of secondCleaningSettings) {
      if (other !== key) await expect(page.getByRole('combobox', { name: otherLabel, exact: true })).toHaveCount(0);
    }
    await control.selectOption('off');
    await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind: key, value: 'off' } }]);
  });
}

for (const [name, partial, visible] of [
  ['unreported settings', { deviceSettings: { autoRecleaning: null } }, false],
  [
    'unidentified map',
    {
      activeMap: repeatCleaningFloor.id,
      navigationMap: null,
      maps: [repeatCleaningFloor],
      deviceSettings: { autoRecleaning: 'off', autoRewashing: 'allModes' },
    },
    true,
  ],
  [
    'active cleaning',
    {
      phase: 'cleaning',
      workActive: true,
      canCancel: true,
      activeMap: repeatCleaningFloor.id,
      navigationMap: repeatCleaningFloor.id,
      maps: [repeatCleaningFloor],
      deviceSettings: { autoRecleaning: 'off', autoRewashing: 'allModes' },
    },
    true,
  ],
] as [string, Partial<Snapshot>, boolean][]) {
  test(`repeat cleaning settings respect ${name}`, async ({ page }) => {
    await mockBridge(page, partial);
    await page.route('**/api/v1/maps/main?*', route =>
      route.fulfill({
        json: {
          ...demoMaps.main,
          revision: repeatCleaningFloor.revision,
          deviceId: device.id,
        },
      }),
    );
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expandRobotSettings(page);
    for (const [, label] of secondCleaningSettings) {
      const control = page.getByRole('combobox', { name: label, exact: true });
      if (visible) await expect(control).toBeDisabled();
      else await expect(control).toHaveCount(0);
    }
    if (name === 'unidentified map')
      await expect(page.getByText('An active saved map is required to change repeat-cleaning settings.')).toBeVisible();
  });
}

test('legacy mop swing sends exactly one semantic selection', async ({ page }) => {
  await mockBridge(page, { deviceSettings: { mopPadSwing: 'daily' } });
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
  const swing = page.getByRole('combobox', { name: 'Mop edge swing', exact: true });
  await expect(swing).toHaveValue('daily');
  await expect(swing.locator('option')).toHaveCount(4);
  await swing.selectOption('off');
  await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind: 'mopPadSwing', value: 'off' } }]);
});

for (const [name, partial, visible] of [
  ['unreported', { deviceSettings: { mopPadSwing: null } }, false],
  ['extension disabled but present', { deviceSettings: { mopPadSwing: 'daily', mopExtend: false } }, false],
  ['extension frequency present', { deviceSettings: { mopPadSwing: 'daily', mopExtendFrequency: 'high' } }, false],
  ['busy', { phase: 'cleaning', workActive: true, canCancel: true, deviceSettings: { mopPadSwing: 'weekly' } }, true],
] as const) {
  test(`legacy mop swing respects ${name}`, async ({ page }) => {
    await mockBridge(page, partial);
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expandRobotSettings(page);
    const swing = page.getByRole('combobox', { name: 'Mop edge swing', exact: true });
    if (visible) await expect(swing).toBeDisabled();
    else await expect(swing).toHaveCount(0);
  });
}

test('intensive carpet switch is hidden when carpet avoidance is selected', async ({ page }) => {
  await mockBridge(page, { deviceSettings: { intensiveCarpet: true, carpetStrategy: 'avoid' } });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  await expect(page.getByRole('switch', { name: 'Intensive carpet cleaning', exact: true })).toHaveCount(0);
});
