import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { demoMaps } from '../apps/web/src/demo';
import { emptySnapshot } from '../packages/api-contracts';
import type { SavedLivingKitchen, Snapshot } from '../packages/api-contracts';
import { device, mockBridge } from './support/dreame-page';

test('paused cleaning retains its map and dock evidence while important alerts await acknowledgement', async ({
  page,
  context,
}) => {
  const now = Date.now();
  const floor = { id: 'main', name: 'Main floor', revision: 'floor-geometry' };
  const snapshot: Snapshot = {
    ...emptySnapshot,
    connection: 'online',
    phase: 'paused',
    device,
    maps: [floor],
    activeMap: floor.id,
    workActive: true,
    cleaningJob: true,
    cleaningScope: 'all',
    mode: 'both',
    modes: ['both'],
    coordinationArmed: true,
    mapHoldReady: false,
    freshness: { http: 'online', mqtt: 'online', geometryAt: now - 15_000, progressAt: now - 150_000 },
    live: { id: floor.id, activeRooms: [] },
    attention: [],
  };
  const area: SavedLivingKitchen = {
    format: 2,
    id: 'fixture',
    name: 'Table',
    mode: 'mop',
    sweepPasses: 1,
    settings: { route: 'slow' },
    baseSignature: 'fixture-map',
    strategy: null,
    calibration: {
      revision: 'prior-revision',
      roomIds: [1],
      tableExclusion: [130, 100, 430, 400],
      marginMm: 20,
      mopPasses: 2,
    },
  };
  const warning = { id: 'warning-one', since: now, kind: 'dockingInterrupted' } as const;
  const message = 'Return to the dock was interrupted. Charging has not been confirmed.';
  let rejectAck = true;
  let commandWrites = 0;
  const publish = (client: Page) =>
    client.evaluate(
      value =>
        window.dispatchEvent(
          new MessageEvent('mock-drive-snapshot', {
            data: JSON.stringify(value),
          }),
        ),
      snapshot,
    );
  async function open(client: Page) {
    await mockBridge(client, snapshot);
    await client.route('**/api/v1/maps/main?*', route =>
      route.fulfill({
        json: {
          ...demoMaps.main,
          revision: floor.revision,
          deviceId: device.id,
          dock: { x: 200, y: 200, angle: 0 },
        },
      }),
    );
    await client.route('**/api/v1/devices/test-robot/maps/main/view', route => route.fulfill({ json: null }));
    await client.route('**/api/v1/devices/test-robot/maps/main/exclusion-plans', route =>
      route.fulfill({ json: [area] }),
    );
    await client.route('**/api/v1/devices/test-robot/maps/main/exclusion-run', route =>
      route.fulfill({ json: { phase: 'idle', restriction: 'inactive' } }),
    );
    await client.route('**/api/v1/devices/test-robot/map-refresh', route => {
      snapshot.freshness!.geometryAt = Date.now();
      return route.fulfill({ json: { status: 'confirmed', floor: floor.id } });
    });
    await client.route('**/api/v1/devices/test-robot/attention/warning-one/acknowledge', route => {
      expect(route.request().method()).toBe('POST');
      if (rejectAck) return route.fulfill({ status: 500 });
      snapshot.attention = [];
      return route.fulfill({ json: { acknowledged: true } });
    });
    await client.route('**/api/v1/commands', route => {
      if (route.request().method() === 'POST') commandWrites++;
      return route.fulfill({ json: [] });
    });
    await client.goto('/');
  }
  await open(page);
  const marker = page.locator('.dock-marker');
  await expect(marker).toHaveAttribute('data-source', 'saved');
  const savedPosition = await marker.getAttribute('transform');
  const panel = page.getByRole('region', { name: 'Temporary no-go area' });
  await expect(panel.getByRole('button', { name: 'Temporary area options: Table' })).toBeVisible();
  await expect(
    panel.getByText('You can apply the temporary area after the robot finishes its current activity.'),
  ).toBeVisible();
  await expect(panel.getByText('Setup and start require the current active map.')).toHaveCount(0);
  await expect(page.getByText('Cleaning is paused. The robot did not report the reason.')).toBeVisible();
  await page.getByRole('button', { name: 'Refresh map from robot', exact: true }).click();
  await expect(page.getByText('The active map was confirmed.', { exact: true })).toBeVisible();
  const older = page.getByText('Last reported cleaning path. The robot has not sent a newer path.');
  await expect(older).toHaveCount(0);
  snapshot.phase = 'cleaning';
  await publish(page);
  await expect(older).toBeVisible();
  snapshot.phase = 'paused';
  await publish(page);
  await expect(older).toHaveCount(0);

  snapshot.liveDock = { id: floor.id, revision: 'obsolete-map', pose: { x: 600, y: 300, angle: 180 }, observedAt: now };
  await publish(page);
  await expect(marker).toHaveAttribute('data-source', 'saved');
  snapshot.liveDock.revision = floor.revision;
  snapshot.pauseReason = 'docking';
  snapshot.attention = [warning];
  await publish(page);
  await expect(marker).toHaveAttribute('data-source', 'live');
  await expect(marker).not.toHaveAttribute('transform', savedPosition!);
  await expect(page.getByText(message, { exact: true })).toBeVisible();

  const second = await context.newPage();
  await open(second);
  await expect(second.getByText(message, { exact: true })).toBeVisible();
  snapshot.faults = [];
  await publish(page);
  const acknowledge = page.getByRole('button', { name: `Acknowledge alert · ${message}`, exact: true });
  await acknowledge.click();
  await expect(page.getByText('Could not save the acknowledgement. Try again.')).toBeVisible();
  await expect(page.getByText(message, { exact: true })).toBeVisible();
  rejectAck = false;
  // The other page was opened over this one, and a browser can stop drawing a page in the background.
  await page.bringToFront();
  await acknowledge.click();
  await expect(page.getByText(message, { exact: true })).toHaveCount(0);
  await second.reload();
  await expect(second.getByRole('region', { name: 'Temporary no-go area' })).toBeVisible();
  await expect(second.getByText(message, { exact: true })).toHaveCount(0);
  expect(commandWrites).toBe(0);
});

const pushSnapshot = (page: Page, snapshot: Snapshot) =>
  page.evaluate(
    value => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(value) })),
    snapshot,
  );

test('mop after vacuuming shows the running stage, its percentage and an estimate of the whole program', async ({
  page,
}) => {
  const vacuum = { program: 'sweepThenMop', activity: 'sweep', stage: 1, stages: 2, stageDone: false } as const;
  const snapshot: Snapshot = {
    ...emptySnapshot,
    device,
    connection: 'online',
    phase: 'cleaning',
    cleaningJob: true,
    mode: 'sweepThenMop',
    cleaningProgress: 94,
    cleaningTask: vacuum,
  };
  await mockBridge(page, snapshot);
  await page.goto('/');
  const card = page.getByRole('region', { name: 'Cleaning progress' });
  const stage = card.getByRole('progressbar', { name: 'Current stage progress' });
  const program = card.getByRole('progressbar', { name: 'Whole program' });
  await expect(card.locator('strong')).toHaveText('Mop after vacuuming');
  await expect(card.locator('.cleaning-progress-stage')).toHaveText('Stage 1 of 2 · Vacuum');
  await expect(stage).toHaveAttribute('aria-valuenow', '94');
  await expect(program).toHaveAttribute('aria-valuenow', '47');
  await expect(card.getByTitle('Estimate, each stage weighted equally')).toContainText('47%');
  // On a wide card everything stands in one row, so that the map keeps the height.
  expect((await card.boundingBox())!.height).toBeLessThan(90);

  // The robot ends the vacuum task at the station, then starts mopping by itself.
  await pushSnapshot(page, {
    ...snapshot,
    phase: 'docked',
    cleaningJob: false,
    cleaningProgress: null,
    cleaningTask: { ...vacuum, activity: null, stageDone: true },
  });
  await expect(card.getByText('Waiting for the next stage')).toBeVisible();
  await expect(program).toHaveAttribute('aria-valuenow', '50');
  await pushSnapshot(page, {
    ...snapshot,
    phase: 'stationBusy',
    stationStatus: 'stationWashing',
    cleaningProgress: null,
    cleaningEstimate: 0,
    cleaningTask: { ...vacuum, activity: 'mop', stage: 2 },
  });
  await expect(card.locator('.cleaning-progress-stage')).toHaveText('Stage 2 of 2 · Mop');
  await expect(stage).toHaveAttribute('aria-valuenow', '0');
  await expect(program).toHaveAttribute('aria-valuenow', '50');
  // What the robot does at the moment is told once, above the map.
  await expect(page.locator('.map-status')).toContainText('Washing pads');
  await expect(card).not.toContainText('Washing pads');
  await pushSnapshot(page, {
    ...snapshot,
    cleaningProgress: 2,
    cleaningTask: { ...vacuum, activity: 'mop', stage: 2 },
  });
  await expect(stage).toHaveAttribute('aria-valuenow', '2');
  await expect(program).toHaveAttribute('aria-valuenow', '51');
  await pushSnapshot(page, {
    ...snapshot,
    phase: 'docked',
    cleaningJob: false,
    cleaningProgress: null,
    cleaningTask: null,
  });
  await expect(card).toHaveCount(0);
});

test('a shortcut names the stage it is in and the one that follows', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 });
  const task = {
    program: 'shortcut',
    activity: 'sweep',
    stage: 1,
    stages: 2,
    stageDone: false,
    stageActivities: ['sweep', 'mop'],
  } as const;
  const snapshot: Snapshot = {
    ...emptySnapshot,
    device,
    connection: 'online',
    phase: 'cleaning',
    cleaningJob: true,
    mode: 'sweep',
    cleaningProgress: 100,
    cleaningTask: { ...task, stageActivities: [...task.stageActivities] },
  };
  await mockBridge(page, snapshot);
  await page.goto('/');
  const card = page.getByRole('region', { name: 'Cleaning progress' });
  await expect(card.locator('.cleaning-progress-stage')).toHaveText('Stage 1 of 2 · Vacuum');
  await expect(card.locator('.cleaning-step')).toHaveText(['Vacuum', 'Mop']);
  await expect(card.getByRole('progressbar', { name: 'Whole program' })).toHaveAttribute('aria-valuenow', '50');
});

test('the progress card fits a phone and stays readable in Hebrew', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 });
  await mockBridge(page, {
    phase: 'paused',
    cleaningJob: true,
    mode: 'sweepThenMop',
    cleaningProgress: 94,
    cleaningTask: { program: 'sweepThenMop', activity: 'sweep', stage: 1, stages: 2, stageDone: false },
  });
  await page.addInitScript(() => localStorage.setItem('dreame.lang', 'he'));
  await page.goto('/');
  const card = page.getByRole('region', { name: 'התקדמות הניקיון' });
  await expect(card.locator('strong')).toHaveText('שטיפה אחרי שאיבה');
  await expect(card.locator('.cleaning-progress-stage')).toHaveText('שלב 1 מתוך 2 · שאיבה');
  await expect(card).not.toContainText('הניקיון הושהה');
  await expect(card.getByText('כ־47%')).toBeVisible();
  expect(await card.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
});

test('separate passes show the verified stage of the run', async ({ page }) => {
  const snapshot: Snapshot = {
    ...emptySnapshot,
    device,
    connection: 'online',
    phase: 'cleaning',
    cleaningJob: true,
    mode: 'mop',
    cleaningProgress: 42,
    coordinationArmed: true,
    coordinationUpdatedAt: Date.now(),
    cleaningTask: { program: 'mop', activity: 'mop', stage: 1, stages: 1, stageDone: false },
    sharedRun: { id: 'run', state: 'dispatching', stage: 1, total: 3, controlPaused: false, program: 'sweepThenMop' },
  };
  await mockBridge(page, snapshot);
  await page.goto('/');
  const card = page.getByRole('region', { name: 'Cleaning progress' });
  await expect(card.locator('.cleaning-progress-stage')).toHaveText('Stage 2 of 3 · Mop');
  await expect(card.getByRole('progressbar', { name: 'Current stage progress' })).toHaveAttribute(
    'aria-valuenow',
    '42',
  );
  await pushSnapshot(page, { ...snapshot, cleaningProgress: null });
  await expect(card.getByRole('progressbar')).toHaveCount(0);
  await expect(card.getByText('The percentage appears with the robot’s next report')).toBeVisible();
  await expect(card.locator('.cleaning-progress-stage')).toHaveText('Stage 2 of 3 · Mop');
  await pushSnapshot(page, { ...snapshot, cleaningProgress: null, cleaningEstimate: 40 });
  await expect(card.locator('.cleaning-ring')).toHaveText('~40%');
  await expect(card.getByText('An estimate from the floor already covered on the map')).toBeVisible();
});

test('a wash in the station, also between two stages, takes nothing off the map', async ({ page }) => {
  const now = Date.now();
  const floor = { id: 'main', name: 'Main floor', revision: 'floor-geometry' };
  const vacuum = { program: 'sweepThenMop', activity: 'sweep', stage: 1, stages: 2, stageDone: false } as const;
  const rooms = demoMaps.main!.rooms.slice(0, 1).map(room => room.id);
  const path = 'M 100 100 L 300 100 L 300 200';
  const snapshot: Snapshot = {
    ...emptySnapshot,
    connection: 'online',
    phase: 'cleaning',
    device,
    maps: [floor],
    activeMap: floor.id,
    workActive: true,
    cleaningJob: true,
    cleaningScope: 'rooms',
    mode: 'sweepThenMop',
    cleaningProgress: 60,
    cleaningTask: vacuum,
    freshness: { http: 'online', mqtt: 'online', geometryAt: now, progressAt: now },
    live: { id: floor.id, activeRooms: rooms, path, coverage: { sweep: path, mop: '' } },
  };
  await mockBridge(page, snapshot);
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({ json: { ...demoMaps.main, revision: floor.revision, deviceId: device.id } }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/main/view', route => route.fulfill({ json: null }));
  await page.goto('/');
  const cleaned = page.locator('.map-stage path[d="' + path + '"]').first();
  const active = page.locator('[data-room-state="active"]');
  await expect(cleaned).toBeAttached();
  await expect(active).toHaveCount(rooms.length);
  // The robot has been standing in the station for minutes, and sends no new path.
  const resting = { ...snapshot, freshness: { ...snapshot.freshness!, progressAt: now - 200_000 } };
  for (const change of [
    { phase: 'stationBusy', stationStatus: 'stationWashing' },
    { phase: 'docked', charging: true, cleaningJob: false, cleaningScope: null, cleaningProgress: null },
  ] as Partial<Snapshot>[]) {
    const between = change.cleaningJob === false && { cleaningTask: { ...vacuum, activity: null, stageDone: true } };
    await pushSnapshot(page, { ...resting, ...change, ...between });
    await expect(page.locator('.map-status')).toContainText(between ? 'Waiting at the dock' : 'Washing pads');
    await expect(cleaned).toBeAttached();
    await expect(active).toHaveCount(rooms.length);
    await expect(page.getByText('Last reported cleaning path.')).toHaveCount(0);
  }
});
