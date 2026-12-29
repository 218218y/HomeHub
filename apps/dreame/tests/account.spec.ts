import { expect, test } from '@playwright/test';
import { emptySnapshot } from '../packages/api-contracts';
import { mockBridge, serveMount } from './support/dreame-page';

for (const [name, reply] of [
  ['the gateway cannot be asked', { status: 503, json: {} }],
  ['the gateway reports a view-only account', { json: { role: 'view' } }],
  ['the gateway reply names no known role', { json: { role: 'owner' } }],
] as const)
  test('a mounted page stays read-only when ' + name, async ({ page }) => {
    const device = { id: 'robot', name: 'Robot', model: 'test-model', firmware: '1.0' };
    const writes: string[] = [];
    page.on('request', request => {
      if (!['GET', 'HEAD'].includes(request.method())) writes.push(request.url());
    });
    await page.addInitScript(() => {
      localStorage.setItem('dreame.mode', 'live');
      window.EventSource = class {
        close() {}
      } as unknown as typeof EventSource;
    });
    await page.route(
      url => url.pathname === '/api/v1/status',
      route => route.fulfill(reply),
    );
    await page.route('**/api/v1/session', route =>
      route.fulfill({
        json: {
          csrf: 'test',
          devices: [device],
          snapshot: { ...emptySnapshot, connection: 'online', phase: 'docked', device },
        },
      }),
    );
    await serveMount(page);
    await page.goto('/apps/dreame/');
    await expect(page.locator('.map-warning[data-note="true"]')).toBeVisible();
    expect(writes).toEqual([]);
  });

test('account settings switch robots and command payloads target the newly selected robot', async ({ page }) => {
  const first = { id: 'robot-one', name: 'First robot', model: 'first-model', firmware: '1.0' };
  const second = { id: 'robot-two', name: 'Second robot', model: 'second-model', firmware: '2.0' };
  const online = { ...emptySnapshot, connection: 'online', phase: 'docked' };
  let restoring = true;
  let selected = first;
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      onmessage?: (event: MessageEvent) => void;
      forward = (event: Event) => this.onmessage?.(event as MessageEvent);
      constructor() {
        window.addEventListener('mock-snapshot', this.forward);
        document.documentElement.dataset.mockEventSource = 'ready';
      }
      close() {
        window.removeEventListener('mock-snapshot', this.forward);
      }
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'test-only',
        devices: restoring ? [] : [first, second],
        snapshot: restoring
          ? { ...emptySnapshot, connection: 'connecting' }
          : { ...online, device: selected, coordinationArmed: selected.id === first.id },
      },
    }),
  );
  await page.route('**/api/v1/device', async route => {
    expect(route.request().postDataJSON()).toEqual({ id: second.id });
    selected = second;
    await route.fulfill({ json: { ...online, device: selected, coordinationArmed: selected.id === first.id } });
  });
  await page.route('**/api/v1/commands', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: [] });
    expect(route.request().postDataJSON()).toMatchObject({ deviceId: second.id, command: { kind: 'start' } });
    await route.fulfill({ json: { id: route.request().postDataJSON().id, status: 'accepted' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'הגדרות', exact: true }).click();
  const picker = page.getByLabel('מעבר בין השואבים');
  await expect(page.locator('html')).toHaveAttribute('data-mock-event-source', 'ready');
  restoring = false;
  await page.evaluate(
    snapshot =>
      window.dispatchEvent(
        new MessageEvent('mock-snapshot', {
          data: JSON.stringify(snapshot),
        }),
      ),
    { ...online, device: first, devices: [first, second], coordinationArmed: true },
  );
  await expect(picker).toHaveValue(first.id);
  await picker.selectOption(second.id);
  await expect(picker).toHaveValue(second.id);
  await expect(page.getByText(second.model, { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: 'הגדרות', exact: true }).click();
  await expect(picker).toHaveValue(second.id);
  await page.getByRole('button', { name: 'לוח שליטה', exact: true }).click();
  const sent = page.waitForRequest(request => request.url().endsWith('/api/v1/commands'));
  await page.getByRole('button', { name: 'התחל ניקיון', exact: true }).click();
  expect((await sent).postDataJSON()).toMatchObject({ deviceId: second.id });
});

test('two tabs pin their own robots and a lost reply is looked up on the original runtime', async ({
  page,
  context,
}) => {
  const first = { id: '08d21cda-85cc-40f2-970e-28d6e0addaf8', name: 'First robot', model: 'L20', firmware: '1' };
  const second = { id: '85b21352-d356-44da-9cdb-1ec202553a83', name: 'Second robot', model: 'X40', firmware: '1' };
  const devices = [first, second];
  const firstGeneration = 'cd021805-b2cd-4776-95e2-43c00abef5fa';
  const secondGeneration = 'f78d263b-5854-431e-8c55-802060d7224a';
  const live = (device: typeof first) => ({
    ...emptySnapshot,
    connection: 'online',
    phase: 'docked',
    device,
    devices,
    runtimeGeneration: device.id === first.id ? firstGeneration : secondGeneration,
  });
  let preferred = first;
  const commandSeen = Promise.withResolvers<void>();
  const failWrite = Promise.withResolvers<void>();
  const receipts: string[] = [];
  await context.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    const connections: { url: string; deliver: (data: unknown) => void }[] = [];
    window.addEventListener('mock-robot-event', event => {
      const { index, snapshot } = (event as CustomEvent<{ index: number; snapshot: unknown }>).detail;
      connections[index]?.deliver(snapshot);
    });
    window.EventSource = class {
      onmessage?: (event: MessageEvent) => void;
      constructor(url: string) {
        connections.push({
          url,
          deliver: data => this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(data) })),
        });
        document.documentElement.dataset.fixtureDeviceStream =
          new URL(url, location.href).searchParams.get('runtimeDevice') ?? '';
      }
      close() {}
    } as unknown as typeof EventSource;
  });
  await context.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'fixture',
        devices,
        deviceRouting: true,
        snapshot: live(preferred),
      },
    }),
  );
  await context.route('**/api/v1/device', route => {
    const { id, viewOnly } = route.request().postDataJSON();
    const target = devices.find(robot => robot.id === id)!;
    if (!viewOnly) preferred = target;
    return route.fulfill({ json: live(target) });
  });
  await context.route(/\/api\/v1\/commands(?:\/[^?]+)?\?/, async route => {
    const url = new URL(route.request().url());
    const device = url.searchParams.get('runtimeDevice');
    if (route.request().method() === 'POST') {
      expect(route.request().postDataJSON()).toMatchObject({ deviceId: device, command: { kind: 'start' } });
      expect(url.searchParams.get('runtimeGeneration')).toBe(device === first.id ? firstGeneration : secondGeneration);
      if (device === first.id) {
        commandSeen.resolve();
        await failWrite.promise;
        return route.abort('failed');
      }
      return route.fulfill({ json: { id: route.request().postDataJSON().id, status: 'accepted' } });
    }
    if (url.pathname.endsWith('/commands')) return route.fulfill({ json: [] });
    receipts.push(device!);
    expect(url.searchParams.get('runtimeGeneration')).toBe(firstGeneration);
    return route.fulfill({ json: { id: url.pathname.split('/').at(-1), deviceId: first.id, status: 'unknown' } });
  });
  const start = page.getByRole('button', { name: 'התחל ניקיון', exact: true });
  const picker = page.getByLabel('מעבר בין השואבים');
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-fixture-device-stream', first.id);
  const other = await context.newPage();
  await other.goto('/');
  await expect(other.locator('html')).toHaveAttribute('data-fixture-device-stream', first.id);
  await start.click();
  await commandSeen.promise;
  await page.getByRole('button', { name: 'הגדרות', exact: true }).click();
  await expect(picker).toBeEnabled();
  await picker.selectOption(second.id);
  await expect(picker).toHaveValue(second.id);
  await page.evaluate(
    snapshot => {
      for (const index of [0, 1])
        window.dispatchEvent(new CustomEvent('mock-robot-event', { detail: { index, snapshot } }));
    },
    { ...live(first), phase: 'cleaning' },
  );
  await other.getByRole('button', { name: 'הגדרות', exact: true }).click();
  await expect(other.getByLabel('מעבר בין השואבים')).toHaveValue(first.id);
  await expect(picker).toHaveValue(second.id);
  await other.reload();
  await expect(other.locator('html')).toHaveAttribute('data-fixture-device-stream', first.id);
  await page.getByRole('button', { name: 'לוח שליטה', exact: true }).click();
  await expect(start).toBeEnabled();
  failWrite.resolve();
  await expect.poll(() => receipts).toEqual([first.id]);
  await expect(page.getByText('לא התקבל אישור. בדקו את מצב השואב לפני ניסיון נוסף.')).toHaveCount(0);
  await start.click();
});

test('a new tab opens the robot last chosen in this browser, then the home default, skipping robots that are gone', async ({
  page,
  context,
}) => {
  const robot = (id: string, name: string, model: string) => ({ id, name, model, firmware: '1' });
  const first = robot('3f1c9a52-7d0b-4c8e-9a61-2f4e8b7d5c10', 'First robot', 'L20');
  const second = robot('6a2d8e14-93c5-4f7a-b0d2-8c1e5f9a3b27', 'Second robot', 'X40');
  const third = robot('9b4e7c36-1a8f-4d2b-8e5c-3d7f0a6b2c48', 'Third robot', 'S10');
  const gone = '0c5d2f87-4e1a-4b9c-a3d6-7f8e2b1c9d05';
  const devices = [first, second, third];
  const live = (device: typeof first) => ({
    ...emptySnapshot,
    connection: 'online',
    phase: 'docked',
    device,
    devices,
    runtimeGeneration: device.id.replace(/^./, 'e'),
  });
  let defaultDevice = { id: second.id, conflict: false };
  let refuseDefault = false;
  const selections: unknown[] = [];
  const defaults: unknown[] = [];
  await context.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      constructor(url: string) {
        document.documentElement.dataset.fixtureDeviceStream =
          new URL(url, location.href).searchParams.get('runtimeDevice') ?? '';
      }
      close() {}
    } as unknown as typeof EventSource;
  });
  // The engine on this computer shows the first robot.
  await context.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'fixture',
        devices,
        deviceRouting: true,
        snapshot: live(first),
        defaultDevice,
      },
    }),
  );
  await context.route('**/api/v1/device', route => {
    const selection = route.request().postDataJSON();
    selections.push(selection);
    return route.fulfill({ json: live(devices.find(device => device.id === selection.id)!) });
  });
  await context.route('**/api/v1/default-device', route => {
    const choice = route.request().postDataJSON();
    defaults.push(choice);
    if (refuseDefault) {
      // Another computer changed the default first.
      defaultDevice = { id: third.id, conflict: true };
      return route.fulfill({ status: 409, json: {} });
    }
    defaultDevice = { id: choice.id, conflict: false };
    return route.fulfill({ json: defaultDevice });
  });
  const stream = (tab: typeof page) => tab.locator('html');
  const settings = (tab: typeof page) => tab.getByRole('button', { name: 'הגדרות', exact: true }).click();
  const homeDefault = page.getByLabel('שואב ברירת מחדל לבית');

  // Nothing was chosen in this browser yet: the home default opens, not the engine's robot.
  await page.goto('/');
  await expect(stream(page)).toHaveAttribute('data-fixture-device-stream', second.id);
  expect(selections).toEqual([{ id: second.id, viewOnly: true }]);
  // A robot last chosen here that is no longer listed is skipped.
  await page.evaluate(id => localStorage.setItem('dreame.device.last', id), gone);
  const skipped = await context.newPage();
  await skipped.goto('/');
  await expect(stream(skipped)).toHaveAttribute('data-fixture-device-stream', second.id);
  await skipped.close();

  // An explicit choice is remembered for the next tab of this browser, ahead of the home default.
  await settings(page);
  await page.getByLabel('מעבר בין השואבים').selectOption(third.id);
  await expect(page.getByLabel('מעבר בין השואבים')).toHaveValue(third.id);
  expect(await page.evaluate(() => localStorage.getItem('dreame.device.last'))).toBe(third.id);
  const next = await context.newPage();
  await next.goto('/');
  await expect(stream(next)).toHaveAttribute('data-fixture-device-stream', third.id);
  // The tab keeps its own robot after a reload even when the browser's last choice changes.
  await page.evaluate(id => localStorage.setItem('dreame.device.last', id), first.id);
  await next.reload();
  await expect(stream(next)).toHaveAttribute('data-fixture-device-stream', third.id);
  await next.close();

  // Changing the home default switches nothing here and sends the default the page showed.
  await expect(homeDefault).toHaveValue(second.id);
  const before = selections.length;
  await homeDefault.selectOption(first.id);
  await expect(homeDefault).toHaveValue(first.id);
  expect(defaults).toEqual([{ id: first.id, expected: second.id }]);
  expect(selections).toHaveLength(before);
  await expect(page.getByLabel('מעבר בין השואבים')).toHaveValue(third.id);
  // A default changed meanwhile on another computer is shown, with why the choice was not kept.
  refuseDefault = true;
  await homeDefault.selectOption('');
  await expect(homeDefault).toHaveValue(third.id);
  await expect(page.getByText('במחשב אחר נבחרה ברירת מחדל אחרת באותו זמן, ולכן נשמרה הבחירה שלו.')).toBeVisible();
  await expect(page.locator('.dreame-notices')).toContainText('ברירת המחדל לא נשמרה');
  expect(defaults.at(-1)).toEqual({ id: null, expected: first.id });

  // A view-only account follows the engine's robot and cannot change the default.
  const viewer = await context.newPage();
  await viewer.route(
    url => url.pathname === '/',
    async route => {
      const response = await route.fetch();
      const body = (await response.text()).replace(
        '</head>',
        '<meta name="homehub-gateway-role" content="view"></head>',
      );
      await route.fulfill({ response, body });
    },
  );
  const writes = selections.length;
  await viewer.goto('/');
  await expect(stream(viewer)).toHaveAttribute('data-fixture-device-stream', first.id);
  await settings(viewer);
  await expect(viewer.getByLabel('שואב ברירת מחדל לבית')).toBeDisabled();
  expect(selections).toHaveLength(writes);
});

test('Asia Pacific sends SG and a sign-in completed in another tab opens the device picker', async ({ page }) => {
  let authenticated = false;
  const device = { id: 'test-robot', name: 'Test robot', model: 'test.vacuum', firmware: '1.0' };
  await page.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'test-only',
        snapshot: { ...emptySnapshot, connection: authenticated ? 'selectDevice' : 'signedOut' },
        devices: authenticated ? [device] : [],
      },
    }),
  );
  await page.route('**/api/v1/events', route =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ':ready\n\n' }),
  );
  await page.route('**/api/v1/login', async route => {
    expect(route.request().postDataJSON().region).toBe('sg');
    authenticated = true;
    await route.fulfill({ status: 409 });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'חיבור שואב' }).click();
  const region = page.getByLabel('אזור החשבון');
  await region.selectOption({ label: 'אסיה–פסיפיק / סינגפור (SG)' });
  await page.getByLabel('כתובת דוא״ל').fill('test@example.invalid');
  await page.getByLabel('סיסמה').fill('synthetic-password');
  await page.getByRole('button', { name: 'התחברות', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('heading')).toHaveText('בחירת שואב');
  await expect(page.getByRole('dialog').getByText('Test robot')).toBeVisible();
});

test('a refusal from the HomeHub gateway says why the action is unavailable', async ({ page }) => {
  const device = { id: 'refused-robot', name: 'Robot', model: 'test-model', firmware: '1.0' };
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
        snapshot: { ...emptySnapshot, device, connection: 'online', phase: 'docked' },
      },
    }),
  );
  await page.route('**/api/v1/commands', route =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 403, json: { error: 'Forbidden', reason: 'viewOnly' } })
      : route.fulfill({ json: [] }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'התחל ניקיון' }).click();
  await expect(page.locator('.dreame-notices .operation-toast')).toContainText('החשבון מוגדר לצפייה בלבד.');
});

test('a view-only account sees the robot with its controls disabled and sends nothing', async ({ page }) => {
  const device = { id: 'viewed-robot', name: 'Robot', model: 'test-model', firmware: '1.0' };
  const writes: string[] = [];
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      close() {}
    } as unknown as typeof EventSource;
  });
  page.on('request', request => {
    if (request.method() !== 'GET') writes.push(request.url());
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'test-only',
        devices: [device],
        snapshot: { ...emptySnapshot, device, connection: 'online', phase: 'docked' },
      },
    }),
  );
  // The gateway adds this mark to every mounted page.
  await page.route(
    url => url.pathname === '/',
    async route => {
      const response = await route.fetch();
      const body = (await response.text()).replace(
        '</head>',
        '<meta name="homehub-gateway-role" content="view"></head>',
      );
      await route.fulfill({ response, body });
    },
  );
  await page.goto('/');
  await expect(page.getByText('החשבון מוגדר לצפייה בלבד.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'התחל ניקיון' })).toBeDisabled();
  expect(writes).toEqual([]);
});

test('the sign-in dialog explains why the saved Dreame account could not be restored', async ({ page }) => {
  await mockBridge(page, { connection: 'reauthRequired', device: undefined, vaultIssue: 'undecryptable' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Sign in again', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText(
    'The current Windows account could not decrypt the saved sign-in data. Sign in again.',
  );
});
