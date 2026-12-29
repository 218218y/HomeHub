import { expect, test } from '@playwright/test';
import { demoMaps } from '../apps/web/src/demo';
import { emptySnapshot } from '../packages/api-contracts';
import { device, expandRobotSettings, mockBridge, serveMount } from './support/dreame-page';

for (const mount of ['', '/apps/dreame'])
  test(
    'creates an explicitly confirmed room schedule and opens an uploaded obstacle photo' +
      (mount ? ' through the gateway mount' : ''),
    async ({ page }) => {
      const device = { id: 'robot', name: 'Robot', model: 'test-model', firmware: '1.0' };
      await page.addInitScript(() => {
        localStorage.setItem('dreame.mode', 'live');
        window.EventSource = class {
          close() {}
        } as unknown as typeof EventSource;
      });
      await page.route('**/api/v1/session', route =>
        route.fulfill({
          json: {
            csrf: 'test',
            devices: [device],
            snapshot: {
              ...emptySnapshot,
              connection: 'online',
              phase: 'docked',
              device,
              activeMap: '7',
              maps: [{ id: '7', name: 'Ground floor', revision: 'floor-v1' }],
              wetness: 20,
              mode: 'mop',
            },
          },
        }),
      );
      let mapReads = 0;
      await page.route('**/api/v1/maps/7?*', route => {
        const url = new URL(route.request().url());
        expect(url.pathname).toBe(mount + '/api/v1/maps/7');
        expect(url.searchParams.get('deviceId')).toBe(device.id);
        expect(url.searchParams.get('revision')).toBe('floor-v1');
        mapReads++;
        return route.fulfill({
          json: {
            deviceId: device.id,
            id: '7',
            name: 'Ground floor',
            revision: 'floor-v1',
            rotation: 0,
            bounds: [0, 0, 200, 200],
            shapes: [],
            carpet: [],
            walls: [],
            noGo: [],
            rooms: [{ id: 2, name: 'המטבח', center: [50, 50] }],
          },
        });
      });
      let created = false;
      await page.route('**/api/v1/schedules', route =>
        route.fulfill({
          json: {
            supported: true,
            revision: created ? 'list-v2' : 'list-v1',
            items: created
              ? [{ id: 1, time: '15:20', days: Array(7).fill(true), weekly: true, enabled: true, rooms: [2] }]
              : [],
          },
        }),
      );
      await page.route('**/api/v1/commands', route => {
        const body = route.request().postDataJSON();
        expect(body).toMatchObject({
          deviceId: device.id,
          command: {
            kind: 'schedule',
            revision: 'list-v1',
            change: {
              kind: 'add',
              draft: { floor: '7', mapRevision: 'floor-v1', rooms: [2], time: '15:20', mode: 1, wetness: 20 },
            },
          },
        });
        created = true;
        return route.fulfill({ json: { id: body.id, status: 'verified' } });
      });
      // An unmarked mounted page asks the gateway which role the account has.
      if (mount) {
        await serveMount(page);
        await page.route(
          url => url.pathname === '/api/v1/status',
          route => route.fulfill({ json: { role: 'control' } }),
        );
      }
      await page.route('**/api/v1/obstacles', route =>
        route.fulfill({ json: [{ id: 'server-selected-id', pet: false }] }),
      );
      await page.route('**/api/v1/obstacles/server-selected-id/photo', route => {
        expect(new URL(route.request().url()).pathname).toBe(mount + '/api/v1/obstacles/server-selected-id/photo');
        return route.fulfill({
          contentType: 'image/png',
          body: Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQI12NgYGBgAAAABQABXvMqOgAAAABJRU5ErkJggg==',
            'base64',
          ),
        });
      });
      await page.goto(mount + '/');
      await expect(page.locator('.dashboard .map-canvas')).toBeVisible();
      await page.getByRole('button', { name: 'תזמון', exact: true }).click();
      await page.getByRole('button', { name: 'תזמן ניקיון' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('שעת התחלה').fill('15:20');
      await dialog.getByRole('button', { name: 'המטבח' }).click();
      await dialog.getByRole('button', { name: 'שמירה' }).click();
      await expect(page.locator('.schedule-list')).toContainText('15:20');
      expect(mapReads).toBe(1);
      await page.getByRole('button', { name: 'תמונות', exact: true }).click();
      await page.getByRole('button', { name: 'תמונת מכשול 1' }).click();
      const photo = page.getByRole('dialog').getByRole('img', { name: 'תמונת מכשול' });
      await expect(photo).toBeVisible();
      await expect.poll(() => photo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    },
  );

test('blocked schedules navigate directly to the command journal without changing ordinary settings entry', async ({
  page,
}) => {
  await mockBridge(page, { deviceSettings: { volume: 55, childLock: false } });
  await page.route('**/api/v1/schedules', route =>
    route.fulfill({ json: { supported: true, blocked: true, revision: 'blocked', items: [] } }),
  );
  await page.route('**/api/v1/commands', route =>
    route.fulfill({
      json:
        route.request().method() === 'POST' ? { id: route.request().postDataJSON().id, status: 'settingsChanged' } : [],
    }),
  );
  await page.setViewportSize({ width: 1024, height: 600 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Schedules', exact: true }).click();
  await page.getByRole('button', { name: 'Operations awaiting verification', exact: true }).click();
  const journal = page.getByRole('region', { name: 'Operations awaiting verification' });
  await expect(journal).toBeFocused();
  await expect(journal.getByRole('heading')).toBeInViewport({ ratio: 1 });
  await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  await expect(page.getByRole('slider', { name: /Voice volume/ })).toBeInViewport({ ratio: 1 });
  await expect(journal).not.toBeFocused();
  await expect
    .poll(() => page.locator('.content[data-page="settings"]').evaluate(element => element.scrollTop))
    .toBe(0);
  await page.getByRole('switch', { name: 'Child lock', exact: true }).click();
  await page.getByRole('button', { name: 'Operations awaiting verification', exact: true }).click();
  await expect(journal).toBeFocused();
  await expect(journal.getByRole('heading')).toBeInViewport({ ratio: 1 });
});

test('schedule timing edits use the captured revision and preserve the existing recurrence type', async ({ page }) => {
  await mockBridge(page);
  const first = {
    id: 4,
    time: '09:00',
    days: [true, false, false, false, false, false, false],
    weekly: true,
    enabled: false,
    rooms: [1, 2],
    timingEditable: true,
  };
  const second = { ...first, id: 6, time: '18:00', timingEditable: false };
  let list = { supported: true, revision: 'v1', items: [first, second] };
  const sent: unknown[] = [];
  await page.route('**/api/v1/schedules', route => route.fulfill({ json: list }));
  await page.route('**/api/v1/commands', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    const body = route.request().postDataJSON();
    sent.push(body.command);
    list = {
      ...list,
      revision: 'v2',
      items: [{ ...first, time: '10:15', days: [true, true, false, false, false, false, false] }, second],
    };
    return route.fulfill({ json: { id: body.id, status: 'verified' } });
  });
  await page.setViewportSize({ width: 1024, height: 600 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Schedules', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Edit schedule timing 18:00' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Edit schedule timing 09:00' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit schedule timing' });
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeDisabled();
  await dialog.getByLabel('Start time').fill('10:15');
  await dialog.getByRole('button', { name: 'Tue', exact: true }).click();
  expect(sent).toEqual([]);
  await save.click();
  await expect
    .poll(() => sent)
    .toEqual([
      {
        kind: 'schedule',
        revision: 'v1',
        change: {
          kind: 'editTiming',
          id: 4,
          time: '10:15',
          days: [true, true, false, false, false, false, false],
        },
      },
    ]);
  await expect(page.getByRole('button', { name: 'Edit schedule timing 10:15' })).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Enable schedule 10:15' })).toHaveAttribute('aria-checked', 'false');
});

test('schedule room options edit independently and use the captured revision', async ({ page }) => {
  await mockBridge(page, { ...emptySnapshot, device, connection: 'online', phase: 'docked', wetness: 16 });
  const tasks = [
    { room: 2, passes: 1, suction: 1, mode: 2, wetness: 16 },
    { room: 4, passes: 1, suction: 1, mode: 2, wetness: 16 },
  ];
  const item = {
    id: 1,
    time: '22:00',
    days: Array(7).fill(true),
    weekly: true,
    enabled: true,
    rooms: [2, 4],
    roomTasks: tasks,
  };
  let list = { supported: true, revision: 'v1', items: [item] };
  const sent: unknown[] = [];
  await page.route('**/api/v1/schedules', route => route.fulfill({ json: list }));
  await page.route('**/api/v1/commands', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    const body = route.request().postDataJSON();
    sent.push(body.command);
    list = { ...list, revision: 'v2', items: [{ ...item, roomTasks: body.command.change.tasks }] };
    return route.fulfill({ json: { id: body.id, status: 'verified' } });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Schedules', exact: true }).click();
  await page.getByRole('button', { name: 'Edit cleaning settings 22:00' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit cleaning settings' });
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeDisabled();
  await dialog.locator('fieldset').nth(0).locator('select').nth(1).selectOption('3');
  await dialog.locator('fieldset').nth(1).locator('input[type=number]').fill('24');
  expect(sent).toEqual([]);
  await save.click();
  await expect
    .poll(() => sent)
    .toEqual([
      {
        kind: 'schedule',
        revision: 'v1',
        change: {
          kind: 'editRooms',
          id: 1,
          tasks: [
            { ...tasks[0], passes: 3 },
            { ...tasks[1], wetness: 24 },
          ],
        },
      },
    ]);
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: 'Edit cleaning settings 22:00' }).click();
  await expect(dialog.locator('fieldset').nth(0).locator('select').nth(1)).toHaveValue('3');
  await expect(dialog.locator('fieldset').nth(1).locator('input[type=number]')).toHaveValue('24');
});

test('creates a native schedule with individual settings in the selected room order', async ({ page }) => {
  const floor = { id: '7', name: 'Main floor', revision: 'schedule-map' };
  await mockBridge(page, { activeMap: floor.id, maps: [floor], wetness: 16, mode: 'both', suction: 'standard' });
  await page.route('**/api/v1/maps/7?*', route =>
    route.fulfill({
      json: {
        ...demoMaps.main,
        id: floor.id,
        revision: floor.revision,
        deviceId: device.id,
        rooms: [
          { id: 2, name: 'Room A', center: [50, 50] },
          { id: 4, name: 'Room B', center: [90, 90] },
        ],
      },
    }),
  );
  let list = { supported: true, revision: 'v1', roomCreationSettings: true, items: [] as unknown[] };
  const sent: unknown[] = [];
  await page.route('**/api/v1/schedules', route => route.fulfill({ json: list }));
  await page.route('**/api/v1/commands', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    const body = route.request().postDataJSON();
    sent.push(body.command);
    const draft = body.command.change.draft;
    list = {
      ...list,
      revision: 'v2',
      items: [
        {
          id: 1,
          time: draft.time,
          days: draft.days,
          weekly: true,
          enabled: true,
          rooms: draft.rooms,
          roomTasks: draft.roomTasks,
        },
      ],
    };
    return route.fulfill({ json: { id: body.id, status: 'verified' } });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Schedules', exact: true }).click();
  await page.getByRole('button', { name: 'Schedule cleaning', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Schedule cleaning' });
  await dialog.getByRole('button', { name: 'Room A', exact: true }).click();
  await dialog.getByRole('button', { name: 'Room B', exact: true }).click();
  await dialog.getByRole('checkbox', { name: /Individual room settings/ }).check();
  const rooms = dialog.locator('.schedule-room-editor');
  await rooms.nth(0).locator('select').nth(1).selectOption('3');
  await rooms.nth(1).locator('input[type=number]').fill('24');
  await dialog.getByRole('button', { name: 'Move room earlier Room B', exact: true }).click();
  await expect(rooms.nth(0).locator('legend')).toHaveText('Room B');
  await expect(rooms.nth(0).locator('input[type=number]')).toHaveValue('24');
  await expect(rooms.nth(1).locator('select').nth(1)).toHaveValue('3');
  await rooms.nth(0).locator('input[type=number]').fill('0');
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeDisabled();
  await rooms.nth(0).locator('input[type=number]').fill('24');
  expect(sent).toEqual([]);
  await save.click();
  await expect
    .poll(() => sent)
    .toEqual([
      {
        kind: 'schedule',
        revision: 'v1',
        change: {
          kind: 'add',
          draft: {
            floor: '7',
            mapRevision: 'schedule-map',
            rooms: [4, 2],
            time: '09:00',
            days: Array(7).fill(true),
            weekly: true,
            passes: 1,
            suction: 1,
            mode: 2,
            wetness: 16,
            roomTasks: [
              { room: 4, passes: 1, suction: 1, mode: 2, wetness: 24 },
              { room: 2, passes: 3, suction: 1, mode: 2, wetness: 16 },
            ],
          },
        },
      },
    ]);
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.schedule-list')).toContainText('09:00');
});
