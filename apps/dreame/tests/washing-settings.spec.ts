import { expect, test } from '@playwright/test';
import { expandRobotSettings, mockBridge } from './support/dreame-page';

test('saved station levels remain visible when the robot has blocked editing', async ({ page }) => {
  await mockBridge(page, {
    deviceSettings: {
      selfClean: false,
      storedMopWashLevel: 'daily',
      mopWashLevel: null,
      autoDry: true,
      smartDrying: true,
      storedDryingTime: 3,
      dryingTime: null,
    },
  });
  await page.route('**/api/v1/commands', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    throw new Error('Read-only levels must not send commands');
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  const wash = page.getByRole('combobox', { name: 'Station mop wash level', exact: true });
  const drying = page.getByRole('combobox', { name: 'Pad drying duration', exact: true });
  await expect(wash).toBeDisabled();
  await expect(wash).toHaveValue('daily');
  await expect(wash.locator('option')).toHaveCount(3);
  await expect(drying).toBeDisabled();
  await expect(drying).toHaveValue('3');
  await expect(drying.locator('option')).toHaveCount(3);
});

test('native auto-empty has one setting and a deliberately separate switch', async ({ page }) => {
  await mockBridge(page, { autoEmptyFrequency: 3, deviceSettings: { autoEmptyMode: 'high' } });
  const sent: unknown[] = [];
  await page.route('**/api/v1/commands', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    const { id, command } = route.request().postDataJSON();
    sent.push(command);
    return route.fulfill({ json: { id, status: 'verified' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  const toggle = page.getByRole('switch', { name: 'Automatic dust emptying' });
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  const mode = page.getByRole('combobox', { name: 'Auto-empty frequency' });
  await expect(mode).toHaveValue('high');
  await expect(mode.locator('option')).toHaveCount(3);
  await mode.selectOption('low');
  await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind: 'autoEmptyMode', value: 'low' } }]);
  await toggle.click();
  await expect.poll(() => sent).toHaveLength(2);
  expect(sent[1]).toEqual({ kind: 'setting', setting: { kind: 'autoEmptyMode', value: 'off' } });
  await page.getByRole('button', { name: 'Dock station', exact: true }).click();
  await expect(page.locator('.station-frequency')).toHaveCount(0);
});

for (const [kind, label, dependencies] of [
  ['smartMopWashing', 'Smart mop washing', { selfClean: true }],
  ['silentDrying', 'Quiet pad drying', {}],
] as const) {
  test(`${label} dispatches a single supported station setting`, async ({ page }) => {
    await mockBridge(page, { deviceSettings: { ...dependencies, [kind]: false } });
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
  ['unreported properties', { deviceSettings: { carpetBoost: true, selfClean: true } }, false],
  [
    'disabled prerequisites',
    { deviceSettings: { carpetBoost: false, carpetSensitivity: 'medium', selfClean: false, smartMopWashing: true } },
    false,
  ],
  [
    'busy station',
    {
      phase: 'stationBusy',
      workActive: true,
      deviceSettings: {
        carpetBoost: true,
        carpetSensitivity: 'low',
        selfClean: true,
        smartMopWashing: false,
        silentDrying: true,
      },
    },
    true,
  ],
] as const) {
  test(`advanced robot settings respect ${name}`, async ({ page }) => {
    await mockBridge(page, partial);
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expandRobotSettings(page);
    const controls = [
      page.getByRole('combobox', { name: 'Carpet detection sensitivity', exact: true }),
      page.getByRole('switch', { name: 'Smart mop washing', exact: true }),
      page.getByRole('switch', { name: 'Quiet pad drying', exact: true }),
    ];
    for (const control of controls) {
      if (visible) await expect(control).toBeDisabled();
      else await expect(control).toHaveCount(0);
    }
  });
}

for (const [kind, label, settings, value] of [
  [
    'waterTemperature',
    'Mop wash water temperature',
    { selfClean: true, smartMopWashing: false, waterTemperature: 'warm' },
    'hot',
  ],
  ['mopWashLevel', 'Station mop wash level', { selfClean: true, mopWashLevel: 'daily' }, 'deep'],
] as const) {
  test(`${kind} sends only the selected station setting`, async ({ page }) => {
    await mockBridge(page, { deviceSettings: settings });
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
    await expect(control).toBeEnabled();
    await control.selectOption(value);
    await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind, value } }]);
  });
}

for (const [name, partial, busy] of [
  [
    'smart washing enabled',
    { deviceSettings: { selfClean: true, smartMopWashing: true, waterTemperature: 'warm', mopWashLevel: 'daily' } },
    false,
  ],
  [
    'station busy',
    {
      phase: 'stationBusy',
      workActive: true,
      deviceSettings: { selfClean: true, smartMopWashing: false, waterTemperature: 'warm' },
    },
    true,
  ],
  [
    'no wash capability',
    { deviceSettings: { selfClean: false, waterTemperature: 'warm', mopWashLevel: 'daily' } },
    false,
  ],
] as const) {
  test(`station wash selectors respect ${name}`, async ({ page }) => {
    await mockBridge(page, partial);
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expandRobotSettings(page);
    const temperature = page.getByRole('combobox', { name: 'Mop wash water temperature', exact: true });
    if (busy) await expect(temperature).toBeDisabled();
    else await expect(temperature).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: 'Station mop wash level', exact: true })).toHaveCount(0);
  });
}

for (const [kind, label, settings] of [
  ['hotWashing', 'Hot water mop washing', { selfClean: true, hotWashing: false }],
  ['stainAvoidance', 'Liquid avoidance', { stainAvoidance: false }],
] as const) {
  test(`${kind} dispatches a typed command only for the reported setting`, async ({ page }) => {
    await mockBridge(page, { deviceSettings: settings });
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

for (const [name, settings] of [
  ['smart station', { selfClean: true, hotWashing: true, smartMopWashing: false }],
  ['manual temperature', { selfClean: true, hotWashing: true, waterTemperature: 'warm' }],
  ['washing disabled', { selfClean: false, hotWashing: true }],
  ['not reported', { selfClean: true, hotWashing: null }],
] as const) {
  test(`legacy hot washing is hidden for ${name}`, async ({ page }) => {
    await mockBridge(page, { deviceSettings: settings });
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expandRobotSettings(page);
    await expect(page.getByRole('switch', { name: 'Hot water mop washing', exact: true })).toHaveCount(0);
    await expect(page.getByRole('switch', { name: 'Liquid avoidance', exact: true })).toHaveCount(0);
  });
}

test('liquid avoidance and legacy hot washing remain read-only during work', async ({ page }) => {
  await mockBridge(page, {
    phase: 'stationBusy',
    workActive: true,
    deviceSettings: { selfClean: true, hotWashing: true, stainAvoidance: true },
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  for (const name of ['Hot water mop washing', 'Liquid avoidance']) {
    const control = page.getByRole('switch', { name, exact: true });
    await expect(control).toHaveAttribute('aria-checked', 'true');
    await expect(control).toBeDisabled();
  }
});

test('legacy intensive washing sends a single typed setting from the regular wash state', async ({ page }) => {
  await mockBridge(page, { deviceSettings: { selfClean: true, ultraCleanMode: false, mopWashLevel: 'daily' } });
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
  const control = page.getByRole('switch', { name: 'Extra-intensive mop washing', exact: true });
  await expect(control).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByRole('combobox', { name: 'Station mop wash level', exact: true })).toBeVisible();
  await control.click();
  await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind: 'ultraCleanMode', value: true } }]);
});

for (const [name, partial, hidden, busy] of [
  [
    'active intensive mode',
    { deviceSettings: { selfClean: true, ultraCleanMode: true, mopWashLevel: 'daily' } },
    false,
    false,
  ],
  [
    'modern station',
    { deviceSettings: { selfClean: true, ultraCleanMode: true, smartMopWashing: false } },
    true,
    false,
  ],
  ['no reported support', { deviceSettings: { selfClean: true } }, true, false],
  [
    'busy station',
    { phase: 'stationBusy', workActive: true, deviceSettings: { selfClean: true, ultraCleanMode: false } },
    false,
    true,
  ],
] as const) {
  test(`intensive washing respects ${name}`, async ({ page }) => {
    await mockBridge(page, partial);
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expandRobotSettings(page);
    const control = page.getByRole('switch', { name: 'Extra-intensive mop washing', exact: true });
    if (hidden) await expect(control).toHaveCount(0);
    else if (busy) await expect(control).toBeDisabled();
    else await expect(control).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByRole('combobox', { name: 'Station mop wash level', exact: true })).toHaveCount(0);
  });
}
