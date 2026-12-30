import { expect, test } from '@playwright/test';
import { demoMaps } from '../apps/web/src/demo';
import { driveTargetMap, selectMaps } from '../apps/web/src/mapSelection';
import { emptySnapshot } from '../packages/api-contracts';
import type { Snapshot } from '../packages/api-contracts';
import { device, mockBridge } from './support/dreame-page';

test('driving map uses the active floor and shows reported position above the controls', async ({ page }) => {
  await mockBridge(page, {
    phase: 'idle',
    activeMap: 'main',
    maps: [
      { id: 'main', name: 'Main floor', revision: 'v1' },
      { id: 'upper', name: 'Upper floor', revision: 'v1' },
    ],
    live: { id: 'main', robot: { x: 378, y: 115, angle: 90 }, activeRooms: [] },
    freshness: { http: 'online', mqtt: 'online', progressAt: Date.now() },
  });
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({ json: { ...demoMaps.main, deviceId: device.id, revision: 'v1' } }),
  );
  await page.route('**/api/v1/maps/upper?*', route =>
    route.fulfill({ json: { ...demoMaps.upper, deviceId: device.id, revision: 'v1' } }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/*/view', route => route.fulfill({ json: null }));
  await page.route('**/api/v1/drive', route => {
    expect(route.request().method()).toBe('GET');
    return route.fulfill({ json: { available: true, reverseAvailable: true, stopUncertain: false } });
  });
  await page.goto('/');
  await page.getByRole('combobox', { name: 'Main floor' }).selectOption('upper');
  const launcher = page.getByRole('button', { name: 'Manual drive' });
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  const root = page.locator('html');
  const sizes = [
    { width: 1920, height: 1080 },
    { width: 1440, height: 930 },
    { width: 800, height: 600 },
    { width: 390, height: 844 },
    { width: 360, height: 640 },
    { width: 390, height: 844 },
    { width: 1440, height: 930 },
  ];

  async function checkLayout(size: { width: number; height: number }) {
    await page.setViewportSize(size);
    // Root scrolling and its reserved gutter must both be disabled. A stable
    // gutter without a visible scrollbar can reduce the top-layer containing
    // block by 15px while clientWidth still reports the full viewport.
    await expect(root).toHaveCSS('overflow-y', 'hidden');
    await expect(root).toHaveCSS('scrollbar-gutter', 'auto');
    await expect.poll(() => page.evaluate(() => window.innerWidth - document.documentElement.clientWidth)).toBe(0);
    await expect
      .poll(() =>
        dialog.evaluate(node => {
          const { width } = node.getBoundingClientRect();
          return Math.abs(width - Math.min(1440, document.documentElement.clientWidth - 16));
        }),
      )
      .toBeLessThanOrEqual(1);
    const bounds = (await dialog.boundingBox())!;
    const map = (await dialog.locator('.drive-map').boundingBox())!;
    const pad = (await dialog.locator('.manual-drive-pad').boundingBox())!;
    const stage = (await dialog.locator('.map-stage').boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(7);
    expect(size.width - bounds.x - bounds.width).toBeGreaterThanOrEqual(7);
    expect(bounds.y).toBeGreaterThanOrEqual(7);
    expect(size.height - bounds.y - bounds.height).toBeGreaterThanOrEqual(7);
    expect(Math.abs(bounds.x + bounds.width / 2 - size.width / 2)).toBeLessThanOrEqual(1);
    expect(map.y + map.height).toBeLessThanOrEqual(pad.y);
    expect(pad.x).toBeGreaterThanOrEqual(0);
    expect(pad.x + pad.width).toBeLessThanOrEqual(size.width);
    expect(Math.abs(pad.x + pad.width / 2 - map.x - map.width / 2)).toBeLessThan(2);
    expect(pad.y + pad.height).toBeLessThanOrEqual(size.height);
    expect(stage.height).toBeGreaterThan(size.height * 0.45);
    expect(stage.width).toBeGreaterThan(Math.min(size.width, 1440) * 0.8);
    expect(pad.width).toBeLessThanOrEqual(180);
    expect(
      await dialog.evaluate(
        node => node.scrollHeight <= node.clientHeight + 1 && node.scrollWidth <= node.clientWidth + 1,
      ),
    ).toBe(true);
    // In addition to its bounds, verify that the stop control is not covered
    // by another element at any of the tested viewport sizes.
    expect(
      await dialog.getByRole('button', { name: 'Stop', exact: true }).evaluate(node => {
        const rect = node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }),
    ).toBe(true);
  }

  // Preserve the real page case, then explicitly force a classic background
  // scrollbar even on platforms where the dashboard itself does not overflow.
  // Never disable the shared presentation stylesheet in this test.
  for (const forcedScrollbar of [false, true]) {
    await test.step(forcedScrollbar ? 'With forced background scrollbar' : 'With normal background', async () => {
      await page.setViewportSize({ width: 1440, height: 930 });
      if (forcedScrollbar) await page.addStyleTag({ content: 'html { overflow-y: scroll; }' });
      const previousOverflow = await root.evaluate(node => getComputedStyle(node).overflowY);
      await expect(root).toHaveCSS('scrollbar-gutter', 'stable');
      await launcher.click();
      await expect(dialog.locator('.robot-marker')).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Reverse', exact: true })).toBeEnabled();
      await expect(dialog.locator('.drive-position')).toContainText('Last reported position');
      await expect(dialog.getByRole('button', { name: 'Go to point', exact: true })).toBeDisabled();
      for (const size of sizes) {
        await test.step(`${size.width} × ${size.height}`, () => checkLayout(size));
      }
      await dialog.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect(root).toHaveCSS('overflow-y', previousOverflow);
      await expect(root).toHaveCSS('scrollbar-gutter', 'stable');
    });
  }
});

test('drive map selection distinguishes display fallback from a verified navigation identity', () => {
  const main = { id: 'main', name: 'Main floor', revision: 'v1' };
  const upper = { id: 'upper', name: 'Upper floor', revision: 'v2' };
  const geometry = { map: { ...demoMaps.main, revision: 'v1' }, current: true };
  for (const activeMap of [null, undefined, '', 'missing']) {
    const single = selectMaps({ activeMap, maps: [main] }, '');
    expect(single.drive).toEqual(main);
    expect(driveTargetMap(single.active, geometry)).toBeUndefined();
    const multiple = selectMaps({ activeMap, maps: [main, upper] }, 'upper');
    expect(multiple.drive).toEqual(upper);
    expect(multiple.active).toBeUndefined();
  }
  const singleAuthorized = selectMaps({ activeMap: null, navigationMap: 'main', maps: [main] }, '');
  expect(singleAuthorized.active).toBeUndefined();
  expect(driveTargetMap(singleAuthorized.navigation, geometry)).toEqual({ id: 'main', revision: 'v1' });
  const explicitlyBlocked = selectMaps({ activeMap: 'main', navigationMap: null, maps: [main] }, '');
  expect(driveTargetMap(explicitlyBlocked.navigation, geometry)).toBeUndefined();
  expect(selectMaps({ activeMap: null, navigationMap: 'missing', maps: [main] }, '').navigation).toBeUndefined();
  const confirmed = selectMaps({ activeMap: 'main', maps: [main, upper] }, 'upper');
  expect(confirmed.dashboard).toEqual(upper);
  expect(confirmed.drive).toEqual(main);
  expect(driveTargetMap(confirmed.active, geometry)).toEqual({ id: 'main', revision: 'v1' });
  expect(driveTargetMap(confirmed.active, { ...geometry, current: false })).toBeUndefined();
  expect(driveTargetMap(confirmed.active, { ...geometry, map: { ...geometry.map, revision: 'old' } })).toBeUndefined();
  expect(driveTargetMap(confirmed.active, { ...geometry, map: { ...geometry.map, id: 'upper' } })).toBeUndefined();
  expect(driveTargetMap({ ...main, revision: undefined }, geometry)).toBeUndefined();
  expect(selectMaps({ activeMap: 'missing', maps: [] }, '').drive).toBeUndefined();
});

test('driving map reuses the loaded saved floor while active floor is unknown, then enables navigation when confirmed', async ({
  page,
}) => {
  const revision = 'map-v1';
  const snapshot: Snapshot = {
    ...emptySnapshot,
    device,
    connection: 'online',
    phase: 'idle',
    battery: 80,
    activeMap: null,
    maps: [
      { id: 'main', name: 'Main floor', revision },
      { id: 'upper', name: 'Upper floor', revision },
    ],
  };
  await mockBridge(page, snapshot);
  const mapReads: string[] = [];
  await page.route('**/api/v1/maps/*?*', route => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get('deviceId')).toBe(device.id);
    expect(url.searchParams.get('revision')).toBe(revision);
    const id = url.pathname.split('/').at(-1)!;
    mapReads.push(id);
    return route.fulfill({ json: { ...demoMaps[id], deviceId: device.id, revision } });
  });
  await page.route('**/api/v1/devices/test-robot/maps/*/view', route => route.fulfill({ json: null }));
  await page.route('**/api/v1/drive', route => {
    expect(route.request().method()).toBe('GET');
    return route.fulfill({
      json: { available: true, reverseAvailable: true, goToAvailable: true, stopUncertain: false },
    });
  });
  const commands: unknown[] = [];
  await page.route('**/api/v1/commands', route => {
    commands.push(route.request().postDataJSON());
    return route.fulfill({ status: 409 });
  });
  const publish = (next: Partial<Snapshot>) =>
    page.evaluate(
      value => {
        window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(value) }));
      },
      { ...snapshot, ...next },
    );
  await page.goto('/');
  const dashboard = page.locator('.dashboard > .map-card');
  await expect(dashboard.locator('.map-canvas')).toBeVisible();
  await dashboard.getByRole('combobox').selectOption('upper');
  await expect(dashboard.locator('[data-room-shape="4"]')).toBeVisible();
  await expect(dashboard.locator('[data-room-shape="1"]')).toHaveCount(0);
  const readsBeforeOpening = [...mapReads];
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  const target = dialog.getByRole('button', { name: 'Go to point', exact: true });
  await expect(dialog.locator('.map-canvas')).toBeVisible();
  await expect(dialog.locator('[data-room-shape="4"]')).toBeVisible();
  await expect(dialog.locator('[data-room-shape="1"]')).toHaveCount(0);
  await expect(dialog.locator('.drive-position')).toContainText('active floor not confirmed');
  await expect(dialog.locator('.robot-marker')).toHaveCount(0);
  await expect(target).toBeDisabled();
  expect(mapReads).toEqual(readsBeforeOpening);

  // An unrecognized ID is not evidence that a different floor is active.
  await publish({ activeMap: 'unknown-floor' });
  await expect(dialog.locator('.drive-position')).toContainText('active floor not confirmed');
  await expect(dialog.locator('[data-room-shape="4"]')).toBeVisible();
  await expect(target).toBeDisabled();
  expect(mapReads).toEqual(readsBeforeOpening);

  // Once the engine identifies the active floor, use that floor rather than
  // the manually selected dashboard floor, without reopening the dialog.
  await publish({ activeMap: 'main', live: { id: 'main', robot: { x: 378, y: 115, angle: 90 }, activeRooms: [] } });
  await expect(dialog.locator('[data-room-shape="1"]')).toBeVisible();
  await expect(dialog.locator('.robot-marker')).toBeVisible();
  await expect(dialog.locator('.drive-position')).not.toContainText('active floor not confirmed');
  await expect(target).toBeEnabled();
  await target.click();
  await expect(dialog.locator('.map-stage')).toHaveAttribute('data-picking', 'true');

  // Between two reports the marker moves on instead of jumping. A slow computer draws fewer places on the way.
  const marker = dialog.locator('.robot-marker');
  const places = await marker.evaluateHandle(node => {
    const seen = new Set<string>();
    new MutationObserver(() => seen.add(node.getAttribute('transform')!)).observe(node, { attributes: true });
    return seen;
  });
  const here = await marker.getAttribute('transform');
  await publish({ activeMap: 'main', live: { id: 'main', robot: { x: 478, y: 115, angle: 350 }, activeRooms: [] } });
  await expect.poll(() => places.evaluate(seen => seen.size)).toBeGreaterThan(2);
  await expect(async () => {
    const before = await marker.getAttribute('transform');
    await page.waitForTimeout(600);
    expect(await marker.getAttribute('transform')).toBe(before);
  }).toPass();
  const there = await marker.getAttribute('transform');
  expect(there).not.toBe(here);
  const count = await places.evaluate(seen => seen.size);
  // A robot that was carried away is shown there at once.
  await publish({ activeMap: 'main', live: { id: 'main', robot: { x: 4478, y: 115, angle: 90 }, activeRooms: [] } });
  await expect(marker).not.toHaveAttribute('transform', there!);
  await page.waitForTimeout(200);
  expect(await places.evaluate(seen => seen.size)).toBe(count + 1);
  await publish({ activeMap: 'main', live: { id: 'main', robot: { x: 378, y: 115, angle: 90 }, activeRooms: [] } });

  // Losing active-floor identity during selection immediately removes that
  // authority and the position overlay, but the preview remains available.
  await publish({ activeMap: undefined });
  await expect(target).toBeDisabled();
  await expect(dialog.locator('.map-stage')).not.toHaveAttribute('data-picking', 'true');
  await expect(dialog.locator('.map-canvas')).toBeVisible();
  await expect(dialog.locator('[data-room-shape="1"]')).toHaveCount(0);
  await expect(dialog.locator('.robot-marker')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Send to point' })).toHaveCount(0);
  expect(commands).toEqual([]);
});

test('driving preview keeps the last geometry of the same floor during revision failure without authorizing a destination', async ({
  page,
}) => {
  const snapshot: Snapshot = {
    ...emptySnapshot,
    device,
    connection: 'online',
    phase: 'idle',
    battery: 80,
    activeMap: 'main',
    maps: [{ id: 'main', name: 'Main floor', revision: 'v1' }],
  };
  await mockBridge(page, snapshot);
  let revision = 'v1';
  let fail = false;
  await page.route('**/api/v1/maps/main?*', route =>
    fail
      ? route.fulfill({ status: 503 })
      : route.fulfill({ json: { ...demoMaps.main, deviceId: device.id, revision } }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/main/view', route => route.fulfill({ json: null }));
  await page.route('**/api/v1/drive', route => {
    expect(route.request().method()).toBe('GET');
    return route.fulfill({ json: { available: true, goToAvailable: true, stopUncertain: false } });
  });
  await page.goto('/');
  await expect(page.locator('.dashboard .map-canvas')).toBeVisible();
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  const target = dialog.getByRole('button', { name: 'Go to point', exact: true });
  await expect(target).toBeEnabled();
  fail = true;
  await page.evaluate(
    value => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(value) })),
    { ...snapshot, maps: [{ id: 'main', name: 'Main floor', revision: 'v2' }] },
  );
  await expect(dialog.locator('.map-canvas')).toBeVisible();
  await expect(dialog.locator('.drive-position')).toContainText('Last saved map');
  await expect(target).toBeDisabled();
  const retry = dialog.locator('.drive-position').getByRole('button');
  await expect(retry).toBeVisible();
  revision = 'v2';
  fail = false;
  await retry.click();
  await expect(target).toBeEnabled();
  await expect(dialog.locator('.drive-position')).not.toContainText('Last saved map');
  await expect(dialog.locator('.map-canvas')).toBeVisible();
});

for (const phase of ['idle', 'docked'] as const)
  for (const singleFloor of [false, true]) {
    test(`native point navigation from ${phase} (${singleFloor ? 'single saved floor without live pose' : 'active floor'}) waits for explicit send and is over when the robot stands`, async ({
      page,
    }) => {
      const revision = 'fixture-map-revision';
      await mockBridge(page, {
        phase,
        battery: 80,
        activeMap: singleFloor ? null : 'main',
        navigationMap: 'main',
        maps: [{ id: 'main', name: 'Main floor', revision }],
      });
      await page.route('**/api/v1/maps/main?*', route =>
        route.fulfill({ json: { ...demoMaps.main, deviceId: device.id, revision, noGo: [[125, 100, 175, 150]] } }),
      );
      await page.route('**/api/v1/devices/test-robot/maps/main/view', route => route.fulfill({ json: null }));
      let navigation: 'moving' | 'arrived' | 'ended' | null = null;
      const commands: { kind: string; mapId?: string; revision?: string; point?: number[] }[] = [];
      await page.route('**/api/v1/drive', route => {
        expect(route.request().method()).toBe('GET');
        return route.fulfill({
          json: {
            available: true,
            goToAvailable: true,
            navigationPending: navigation === 'moving',
            navigation,
            stopUncertain: false,
          },
        });
      });
      await page.route('**/api/v1/commands', route => {
        const body = route.request().postDataJSON();
        commands.push(body.command);
        const sent = body.command.kind === 'goTo';
        navigation = sent ? 'moving' : null;
        return route.fulfill({ json: { id: body.id, status: sent ? 'accepted' : 'verified' } });
      });
      await page.goto('/');
      await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Manual drive' });
      const tool = dialog.getByRole('button', { name: 'Go to point', exact: true });
      await expect(tool).toBeEnabled();
      if (singleFloor) {
        await expect(dialog.locator('.drive-position')).toContainText('Single saved floor identified');
        await expect(dialog.locator('.robot-marker')).toHaveCount(0);
      }
      const dock = dialog.getByRole('button', { name: 'Return to charging dock', exact: true });
      // The home tool is for a robot that is away from its dock; a docked robot is already home.
      if (phase === 'idle') await expect(dock).toBeEnabled();
      else await expect(dock).toHaveCount(0);
      await tool.click();
      const room = dialog.locator('[data-room-shape="1"]');
      async function pick(x: number, y: number) {
        const screen = await room.evaluate(
          (element, point) => {
            const p = new DOMPoint(point[0], point[1]).matrixTransform((element as SVGGraphicsElement).getScreenCTM()!);
            return { x: p.x, y: p.y };
          },
          [x, y],
        );
        await page.mouse.click(screen.x, screen.y);
      }
      // Inside the map bounds, but outside every room polygon.
      await pick(200, 40);
      await expect(dialog.locator('.drive-target-marker')).toHaveCount(0);
      await expect(dialog.getByRole('button', { name: 'Send to point' })).toHaveCount(0);
      expect(commands).toEqual([]);
      await pick(150, 125);
      await expect(dialog.getByRole('button', { name: 'Send to point' })).toHaveCount(0);
      await pick(277, 224);
      await expect(dialog.locator('.drive-target-marker')).toBeVisible();
      expect(commands).toEqual([]);
      await dialog.getByRole('button', { name: 'Send to point' }).click();
      await expect.poll(() => commands.length).toBe(1);
      expect(commands[0]).toMatchObject({ kind: 'goTo', mapId: 'main', revision });
      expect(Math.abs(commands[0]!.point![0]! - 277)).toBeLessThanOrEqual(3);
      expect(Math.abs(commands[0]!.point![1]! - 224)).toBeLessThanOrEqual(3);
      await expect(dialog.locator('.drive-target-status')).toContainText('The robot is on its way to the point.');
      // The keys belong to the arrows from the moment that the robot is sent.
      await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
      if (phase === 'idle') {
        navigation = singleFloor ? 'ended' : 'arrived';
        await expect(
          dialog.getByText(singleFloor ? 'is over and the robot stands' : 'The robot arrived at the point.'),
        ).toBeVisible();
        await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
        expect(commands.map(c => c.kind)).toEqual(['goTo']);
      } else {
        await dialog.getByRole('button', { name: 'Stop', exact: true }).click();
        await expect.poll(() => commands.map(c => c.kind)).toEqual(['goTo', 'stop']);
      }
      await expect(dialog.getByRole('button', { name: 'Forward', exact: true })).toBeEnabled();
    });
  }

test('an arrow takes over from a drive to a point: the robot stops, and drives on while the arrow is held', async ({
  page,
}) => {
  const revision = 'fixture-map-revision';
  await mockBridge(page, {
    phase: 'idle',
    battery: 80,
    activeMap: 'main',
    navigationMap: 'main',
    maps: [{ id: 'main', name: 'Main floor', revision }],
  });
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({ json: { ...demoMaps.main, deviceId: device.id, revision } }),
  );
  const log: string[] = [];
  // The robot was sent before this page was opened.
  let moving = true;
  await page.route('**/api/v1/drive', route => {
    if (route.request().method() === 'GET')
      return route.fulfill({
        json: {
          available: true,
          goToAvailable: true,
          stopUncertain: false,
          navigationPending: moving,
          navigation: moving ? 'moving' : null,
        },
      });
    const { action, direction } = route.request().postDataJSON();
    const name = direction ?? action;
    if (log.at(-1) !== name) log.push(name);
    return route.fulfill({
      json:
        action === 'arm'
          ? { lease: 'fixture' }
          : action === 'stop'
            ? { state: 'stopAcknowledged' }
            : { accepted: true },
    });
  });
  let answer: 'stopUnconfirmed' | 'verified' = 'stopUnconfirmed';
  await page.route('**/api/v1/commands', route => {
    const { id, command } = route.request().postDataJSON();
    log.push(`command:${command.kind}`);
    if (answer === 'verified') moving = false;
    return route.fulfill({ json: { id, status: answer } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  const status = dialog.locator('.drive-target-status');
  await expect(status).toContainText('The robot is on its way to the point.');
  await expect(dialog.getByRole('button', { name: 'Forward', exact: true })).toBeEnabled();
  await expect(dialog.getByRole('button', { name: 'Clean here' })).toBeEnabled();

  // Without a confirmed stop nothing is driven, also while the arrow stays down.
  await page.keyboard.down('ArrowUp');
  await expect(status).toContainText('Navigation state is uncertain.');
  expect(log).toEqual(['command:stop']);
  await page.keyboard.up('ArrowUp');

  answer = 'verified';
  await page.keyboard.down('ArrowLeft');
  await expect.poll(() => log).toEqual(['command:stop', 'command:stop', 'arm', 'left']);
  await page.keyboard.up('ArrowLeft');
  await expect(dialog.locator('.drive-status')).toContainText('Standing still.');
});

test('clean here ends the drive, asks the robot where it is and sends one small zone', async ({ page }) => {
  const floor = { id: 'main', name: 'Main floor', revision: 'v1' };
  const snapshot: Snapshot = {
    ...emptySnapshot,
    device,
    connection: 'online',
    phase: 'idle',
    battery: 80,
    mode: 'mop',
    activeMap: floor.id,
    maps: [floor],
    live: { id: floor.id, robot: { x: 0, y: 0, angle: 90 }, activeRooms: [] },
  };
  await mockBridge(page, snapshot);
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({
      json: {
        ...demoMaps.main,
        deviceId: device.id,
        revision: floor.revision,
        bounds: [-3000, -3000, 3000, 3000],
        noGo: [],
      },
    }),
  );
  const log: string[] = [];
  let rests = 0;
  await page.route('**/api/v1/drive', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { available: true, stopUncertain: false } });
    const { action } = route.request().postDataJSON();
    if (log.at(-1) !== action) log.push(action);
    if (action === 'rest') ++rests;
    return route.fulfill({
      json:
        action === 'arm'
          ? { lease: 'fixture' }
          : action === 'stop'
            ? { state: 'stopAcknowledged' }
            : { accepted: true },
    });
  });
  const publish = (next: Partial<Snapshot>) =>
    page.evaluate(
      value => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(value) })),
      { ...snapshot, ...next },
    );
  const seen = (progressAt: number, x: number) => ({
    live: { id: floor.id, robot: { x, y: 0, angle: 90 }, activeRooms: [] },
    freshness: { http: 'fresh', mqtt: 'fresh', robot: 'fresh', progressAt } as const,
  });
  // A robot at rest reports nothing new by itself, so its last position can be much older than now.
  const at = Date.now() - 3_600_000;
  const answers: number[] = [];
  await page.route('**/api/v1/devices/test-robot/map-refresh', async route => {
    log.push('refresh');
    for (const x of answers) await publish({ ...seen(at + 1000, x), phase: 'unknown' });
    return route.fulfill({ json: { status: 'confirmed', floor: floor.id } });
  });
  const commands: unknown[] = [];
  await page.route('**/api/v1/commands', route => {
    const { id, command } = route.request().postDataJSON();
    log.push(command.kind);
    commands.push(command);
    return route.fulfill({ json: { id, status: 'verified' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  const cleanHere = dialog.getByRole('button', { name: 'Clean here' });
  // The button always answers: with the cleaning, or with the reason.
  await cleanHere.click();
  await expect(dialog.getByRole('alert')).toHaveText('The robot reported no recent position. Try again in a moment.');
  expect(commands).toEqual([]);

  await publish(seen(at, 900));
  await dialog.getByRole('group', { name: 'Manual drive' }).focus();
  await page.keyboard.press('ArrowUp');
  await expect(dialog.locator('.drive-status')).toContainText('Standing still.');
  await publish({ ...seen(at, 900), phase: 'unknown' });
  log.length = 0;
  // The resting robot is told to stay until the very moment of the stop.
  const sinceStop = () => log.slice(log.indexOf('stop'));
  answers.push(0);
  await cleanHere.click();
  await expect(dialog.getByText('Waiting for the robot to finish driving…')).toBeVisible();
  // Its place is asked for while it leaves remote control, and nothing is sent before it left.
  await expect.poll(sinceStop).toEqual(['stop', 'refresh']);
  await publish(seen(at + 1000, 0));
  const zone = (left: number, right: number) => ({
    kind: 'zone',
    mapId: floor.id,
    revision: floor.revision,
    passes: 1,
    expectedMode: 'mop',
    zone: [left, -750, right, 750],
  });
  await expect.poll(() => commands).toEqual([zone(-750, 750)]);
  expect(sinceStop()).toEqual(['stop', 'refresh', 'zone']);
  await expect(dialog).toHaveCount(0);

  // A position that the robot sent by itself after it stopped is enough.
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
  rests = 0;
  await page.keyboard.press('ArrowUp');
  await expect.poll(() => rests).toBeGreaterThan(6);
  await publish(seen(at + 2000, 300));
  log.length = 0;
  await cleanHere.click();
  await expect.poll(() => commands).toEqual([zone(-750, 750), zone(-450, 1050)]);
  expect(sinceStop()).toEqual(['stop', 'zone']);
});

test('a charging robot is drawn at the verified dock on the active floor only', async ({ page }) => {
  const main = { id: 'main', name: 'Main floor', revision: 'v1' };
  const upper = { id: 'upper', name: 'Upper floor', revision: 'v1' };
  const snapshot: Snapshot = {
    ...emptySnapshot,
    connection: 'online',
    device,
    phase: 'docked',
    charging: true,
    activeMap: main.id,
    maps: [main, upper],
    live: { id: main.id, robot: { x: 378, y: 115, angle: 90 }, activeRooms: [] },
  };
  await mockBridge(page, snapshot);
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({ json: { ...demoMaps.main, deviceId: device.id, revision: main.revision } }),
  );
  await page.route('**/api/v1/maps/upper?*', route =>
    route.fulfill({
      json: { ...demoMaps.upper, deviceId: device.id, revision: upper.revision, dock: { x: 500, y: 100, angle: 90 } },
    }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/*/view', route => route.fulfill({ json: null }));
  await page.goto('/');
  const dock = page.locator('.dock-marker');
  const robot = page.locator('.robot-marker');
  await expect(dock).toHaveAttribute('data-source', 'saved');
  await expect(robot).toBeVisible();
  const savedPosition = (await dock.getAttribute('transform'))!;
  const reportedPosition = (await robot.getAttribute('transform'))!;
  expect(reportedPosition).not.toBe(savedPosition);

  snapshot.liveDock = {
    id: main.id,
    revision: main.revision,
    pose: { x: 410, y: 140, angle: 90 },
    observedAt: Date.now(),
  };
  await page.evaluate(
    value =>
      window.dispatchEvent(
        new MessageEvent('mock-drive-snapshot', {
          data: JSON.stringify(value),
        }),
      ),
    snapshot,
  );
  await expect(dock).toHaveAttribute('data-source', 'live');
  const confirmedPosition = (await dock.getAttribute('transform'))!;
  expect(confirmedPosition).not.toBe(savedPosition);
  expect(confirmedPosition).not.toBe(reportedPosition);
  await expect(robot).toHaveAttribute('transform', confirmedPosition);

  await page.getByRole('combobox', { name: 'Main floor' }).selectOption(upper.id);
  await expect(dock).toHaveAttribute('data-source', 'saved');
  await expect(robot).toHaveCount(0);
});

test('a saved position is not presented as a live robot location in the drive preview', async ({ page }) => {
  await mockBridge(page, {
    phase: 'idle',
    activeMap: 'main',
    maps: [{ id: 'main', name: 'Main floor', revision: 'v1' }],
  });
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({
      json: { ...demoMaps.main, deviceId: device.id, revision: 'v1', savedRobot: { x: 378, y: 115, angle: 90 } },
    }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/main/view', route => route.fulfill({ json: null }));
  await page.route('**/api/v1/drive', route => route.fulfill({ json: { available: true, stopUncertain: false } }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Manual drive' }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  await expect(dialog.locator('.map-canvas')).toBeVisible();
  await expect(dialog.locator('.robot-marker')).toHaveCount(0);
  await expect(dialog.locator('.drive-position')).toContainText('No reported robot position yet');
});
