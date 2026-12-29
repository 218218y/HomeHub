import { expect, test } from '@playwright/test';
import releaseManifest from '../package.json' with { type: 'json' };
import { emptySnapshot, type Snapshot } from '../packages/api-contracts';
import { device, expandRobotSettings, mockBridge } from './support/dreame-page';

// Editing a three-field charging window is local until explicit save. The
// same request enables the schedule and sets both times, even across midnight.
test('charging schedule saves one complete overnight window without intermediate writes', async ({ page }) => {
  await mockBridge(page, { deviceSettings: { offPeakCharging: { enabled: false, start: '22:00', end: '08:00' } } });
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
  const save = page.getByRole('button', { name: 'Save charging schedule', exact: true });
  const toggle = page.getByRole('switch', { name: 'Enable charging schedule', exact: true });
  await expect(save).toBeDisabled();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await page.getByLabel('Charging start', { exact: true }).fill('23:30');
  await page.getByLabel('Charging end', { exact: true }).fill('06:15');
  await expect(page.getByText('The charging window ends the next day.', { exact: true })).toBeVisible();
  expect(sent).toEqual([]);
  await save.click();
  await expect
    .poll(() => sent)
    .toEqual([
      { kind: 'setting', setting: { kind: 'offPeakCharging', value: { enabled: true, start: '23:30', end: '06:15' } } },
    ]);
});

test('charging schedule rejects an empty enabled interval and discards stale drafts on new observation', async ({
  page,
}) => {
  await mockBridge(page, { deviceSettings: { offPeakCharging: { enabled: true, start: '22:00', end: '08:00' } } });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  const save = page.getByRole('button', { name: 'Save charging schedule', exact: true });
  const end = page.getByLabel('Charging end', { exact: true });
  await end.fill('22:00');
  await expect(save).toBeDisabled();
  await expect(page.getByText('Choose valid, different times when the schedule is enabled.')).toBeVisible();
  await page.evaluate(
    snapshot => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(snapshot) })),
    {
      ...emptySnapshot,
      connection: 'online',
      phase: 'docked',
      device,
      deviceSettings: { offPeakCharging: { enabled: false, start: '21:00', end: '07:00' } },
    },
  );
  await expect(end).toHaveValue('07:00');
  await expect(page.getByRole('switch', { name: 'Enable charging schedule' })).toHaveAttribute('aria-checked', 'false');
  await expect(save).toBeDisabled();
});

for (const [name, partial, visible] of [
  ['unsupported', { deviceSettings: { offPeakCharging: null } }, false],
  [
    'busy',
    {
      phase: 'cleaning',
      workActive: true,
      deviceSettings: { offPeakCharging: { enabled: true, start: '22:00', end: '08:00' } },
    },
    true,
  ],
  [
    'coordination lock',
    { exclusionBusy: true, deviceSettings: { offPeakCharging: { enabled: true, start: '22:00', end: '08:00' } } },
    true,
  ],
] as const) {
  test(`charging schedule respects ${name}`, async ({ page }) => {
    await mockBridge(page, partial);
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expandRobotSettings(page);
    const toggle = page.getByRole('switch', { name: 'Enable charging schedule' });
    if (!visible) await expect(toggle).toHaveCount(0);
    else {
      await expect(toggle).toBeDisabled();
      await expect(page.getByLabel('Charging start', { exact: true })).toBeDisabled();
      await expect(page.getByRole('button', { name: 'Save charging schedule' })).toBeDisabled();
    }
  });
}

// Quiet hours have two different write models. The legacy editor never
// issues a hidden multi-write and a task-list save carries only API fields.
test('daily DND task saves a complete window without leaking its source field', async ({ page }) => {
  await mockBridge(page, {
    deviceSettings: { dndSchedule: { source: 'task', enabled: false, start: '22:00', end: '08:00' } },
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
  await page.getByRole('switch', { name: 'Enable quiet hours', exact: true }).click();
  await page.getByLabel('Quiet hours start', { exact: true }).fill('23:30');
  await page.getByLabel('Quiet hours end', { exact: true }).fill('06:15');
  expect(sent).toEqual([]);
  await page.getByRole('button', { name: 'Save quiet hours', exact: true }).click();
  await expect
    .poll(() => sent)
    .toEqual([
      { kind: 'setting', setting: { kind: 'dndTaskWindow', value: { enabled: true, start: '23:30', end: '06:15' } } },
    ]);
});

test('existing quiet windows edit only the selected task and carry the current list revision', async ({ page }) => {
  const revision = '12345678-1234-5678-9abc-123456789abc';
  const tasks = [
    { id: 1, enabled: true, start: '22:00', end: '08:00', weekdays: 31 },
    { id: 2, enabled: false, start: '14:00', end: '16:00', weekdays: 127 },
  ];
  await mockBridge(page, { deviceSettings: { dndTaskList: { revision, tasks } } });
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
  const first = page.getByRole('group', { name: 'Quiet window 1', exact: true });
  const second = page.getByRole('group', { name: 'Quiet window 2', exact: true });
  await expect(first.getByText('Existing weekdays are preserved')).toBeVisible();
  await expect(second.getByText('Every day')).toBeVisible();
  await second.getByRole('switch', { name: 'Enable quiet hours' }).click();
  await second.getByLabel('Quiet hours start', { exact: true }).fill('13:30');
  await expect(first.getByRole('button', { name: 'Save quiet hours' })).toBeDisabled();
  expect(sent).toEqual([]);
  await second.getByRole('button', { name: 'Save quiet hours' }).click();
  await expect
    .poll(() => sent)
    .toEqual([
      {
        kind: 'setting',
        setting: {
          kind: 'dndTaskEdit',
          value: {
            id: 2,
            revision,
            window: { enabled: true, start: '13:30', end: '16:00' },
          },
        },
      },
    ]);
});

test('a changed quiet-window list resets stale drafts and coordination locks the editor', async ({ page }) => {
  const revision = '12345678-1234-5678-9abc-123456789abc';
  const task = { id: 1, enabled: true, start: '22:00', end: '08:00', weekdays: 31 };
  await mockBridge(page, { deviceSettings: { dndTaskList: { revision, tasks: [task] } } });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  const group = page.getByRole('group', { name: 'Quiet window 1', exact: true });
  await group.getByLabel('Quiet hours start', { exact: true }).fill('23:30');
  await expect(group.getByRole('button', { name: 'Save quiet hours' })).toBeEnabled();
  await page.evaluate(
    snapshot => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(snapshot) })),
    {
      ...emptySnapshot,
      device,
      connection: 'online',
      phase: 'docked',
      exclusionBusy: true,
      deviceSettings: {
        dndTaskList: { revision: '12345678-1234-5678-9abc-123456789abd', tasks: [{ ...task, start: '21:30' }] },
      },
    },
  );
  await expect(group.getByLabel('Quiet hours start', { exact: true })).toHaveValue('21:30');
  await expect(group.getByLabel('Quiet hours start', { exact: true })).toBeDisabled();
  await expect(group.getByRole('button', { name: 'Save quiet hours' })).toBeDisabled();
});

test('a fresh empty quiet-window list permits creation with an explicit revision', async ({ page }) => {
  const revision = '12345678-1234-5678-9abc-123456789abc';
  await mockBridge(page, { deviceSettings: { dndTaskEmptyRevision: revision, dndTaskList: null } });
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
  await expect(page.getByText('No quiet windows are saved on the robot.')).toBeVisible();
  await page.getByRole('button', { name: 'New quiet window', exact: true }).click();
  const group = page.getByRole('group', { name: 'New quiet window' });
  await group.getByLabel('Quiet hours start', { exact: true }).fill('14:00');
  await group.getByLabel('Quiet hours end', { exact: true }).fill('14:00');
  await expect(group.getByRole('button', { name: 'Add quiet window' })).toBeDisabled();
  await group.getByLabel('Quiet hours end', { exact: true }).fill('16:00');
  expect(sent).toEqual([]);
  await group.getByRole('button', { name: 'Add quiet window' }).click();
  await expect
    .poll(() => sent)
    .toEqual([
      {
        kind: 'setting',
        setting: {
          kind: 'dndTaskAdd',
          value: {
            revision,
            window: { enabled: true, start: '14:00', end: '16:00' },
          },
        },
      },
    ]);
});

test('quiet-window deletion is explicit and a changed list invalidates the confirmation', async ({ page }) => {
  const revision = '12345678-1234-5678-9abc-123456789abc';
  const newer = '12345678-1234-5678-9abc-123456789abd';
  const task = { id: 9, enabled: true, start: '22:00', end: '08:00', weekdays: 127 };
  await mockBridge(page, { deviceSettings: { dndTaskList: { revision, tasks: [task], managementSupported: true } } });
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
  await page.getByRole('button', { name: 'Delete window 9', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Confirm deletion' })).toBeVisible();
  expect(sent).toEqual([]);
  await page.evaluate(
    snapshot => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(snapshot) })),
    {
      ...emptySnapshot,
      device,
      connection: 'online',
      phase: 'docked',
      deviceSettings: {
        dndTaskList: { revision: newer, tasks: [{ ...task, start: '21:00' }], managementSupported: true },
      },
    },
  );
  await expect(page.getByRole('button', { name: 'Confirm deletion' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Delete window 9', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm deletion' }).click();
  await expect
    .poll(() => sent)
    .toEqual([{ kind: 'setting', setting: { kind: 'dndTaskDelete', value: { id: 9, revision: newer } } }]);
});

test('legacy DND saves one field explicitly and rejects an equal active interval', async ({ page }) => {
  await mockBridge(page, {
    deviceSettings: { dndSchedule: { source: 'legacy', enabled: true, start: '22:00', end: '08:00' } },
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
  const start = page.getByLabel('Quiet hours start', { exact: true });
  const save = page.getByRole('button', { name: 'Save start time', exact: true });
  await start.fill('08:00');
  await expect(save).toBeDisabled();
  await start.fill('23:30');
  await page.getByLabel('Quiet hours end', { exact: true }).fill('06:15');
  expect(sent).toEqual([]);
  await save.click();
  await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind: 'dndStart', value: '23:30' } }]);
});

for (const source of ['legacy', 'task'] as const) {
  test(`quiet hours ${source} cannot be edited during coordinated work`, async ({ page }) => {
    await mockBridge(page, {
      exclusionBusy: true,
      deviceSettings: { dndSchedule: { source, enabled: true, start: '22:00', end: '08:00' } },
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expandRobotSettings(page);
    await expect(page.getByRole('switch', { name: 'Enable quiet hours' })).toBeDisabled();
    await expect(page.getByLabel('Quiet hours start', { exact: true })).toBeDisabled();
  });
}

for (const [field, label] of [
  ['dndDisableResumeCleaning', 'Prevent resuming during quiet hours'],
  ['dndDisableAutoEmpty', 'Prevent emptying during quiet hours'],
  ['dndReduceVolume', 'Reduce volume during quiet hours'],
] as const) {
  test(`quiet hours policy ${field} writes only its own switch`, async ({ page }) => {
    await mockBridge(page, {
      deviceSettings: {
        dndSchedule: { source: 'legacy', enabled: true, start: '22:00', end: '08:00' },
        [field]: false,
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
    await page.getByRole('switch', { name: label, exact: true }).click();
    await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind: field, value: true } }]);
  });
}

test('quiet hour policies remain available with multiple weekly windows', async ({ page }) => {
  const revision = '12345678-1234-5678-9abc-123456789abc';
  const tasks = [
    { id: 1, enabled: true, start: '22:00', end: '08:00', weekdays: 31 },
    { id: 2, enabled: false, start: '14:00', end: '16:00', weekdays: 127 },
  ];
  const deviceSettings = { dndTaskList: { revision, tasks }, dndSchedule: null, dndDisableAutoEmpty: false };
  await mockBridge(page, { deviceSettings });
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
  const policy = page.getByRole('switch', { name: 'Prevent emptying during quiet hours', exact: true });
  await expect(policy).toBeVisible();
  await policy.click();
  await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind: 'dndDisableAutoEmpty', value: true } }]);
  await page.evaluate(
    snapshot => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(snapshot) })),
    {
      ...emptySnapshot,
      connection: 'online',
      phase: 'docked',
      device,
      deviceSettings: {
        ...deviceSettings,
        dndTaskList: { revision, tasks: tasks.map(task => ({ ...task, enabled: false })) },
      },
    },
  );
  await expect(policy).toHaveCount(0);
});

test('a matching release exposes reported legacy quiet hours without a version warning', async ({ page }) => {
  await mockBridge(
    page,
    {
      deviceSettings: {
        dndUnavailable: null,
        dndSchedule: { source: 'legacy', enabled: false, start: '22:00', end: '08:00' },
      },
    },
    releaseManifest.version,
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  await expect(page.getByRole('switch', { name: 'Enable quiet hours' })).toBeVisible();
  await expect(page.getByRole('alert', { name: 'Dreame versions do not match' })).toHaveCount(0);
});

test('unavailable quiet-hours observation explains the missing controls and recovers without a command', async ({
  page,
}) => {
  await mockBridge(page, { deviceSettings: { volume: 55, dndUnavailable: 'stale' } });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  const publish = (deviceSettings: Snapshot['deviceSettings']) =>
    page.evaluate(
      snapshot => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(snapshot) })),
      { ...emptySnapshot, connection: 'online', phase: 'docked', device, deviceSettings },
    );
  const reasons = {
    stale: 'The last data from the robot is old.',
    unreadable: 'The robot reported quiet hours in an unknown form.',
    notReported: 'The robot does not report quiet hours.',
  } as const;
  for (const reason of ['stale', 'unreadable', 'notReported'] as const) {
    await publish({ volume: 55, dndUnavailable: reason });
    for (const [name, text] of Object.entries(reasons))
      await expect(page.getByText(text)).toHaveCount(name === reason ? 1 : 0);
    await expect(page.getByRole('switch', { name: 'Enable quiet hours' })).toHaveCount(0);
  }
  await publish({
    volume: 55,
    dndUnavailable: null,
    dndSchedule: { source: 'legacy', enabled: false, start: '22:00', end: '08:00' },
  });
  await expect(page.getByText(reasons.notReported)).toHaveCount(0);
  await expect(page.getByRole('switch', { name: 'Enable quiet hours' })).toBeVisible();
});

test('quiet hours policies are hidden when the observed daily window is disabled', async ({ page }) => {
  await mockBridge(page, {
    deviceSettings: {
      dndSchedule: { source: 'legacy', enabled: false, start: '22:00', end: '08:00' },
      dndDisableAutoEmpty: true,
      dndDisableResumeCleaning: true,
      dndReduceVolume: true,
    },
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  await expect(page.getByRole('switch', { name: 'Prevent emptying during quiet hours' })).toHaveCount(0);
  await expect(page.getByRole('switch', { name: 'Prevent resuming during quiet hours' })).toHaveCount(0);
  await expect(page.getByRole('switch', { name: 'Reduce volume during quiet hours' })).toHaveCount(0);
});
