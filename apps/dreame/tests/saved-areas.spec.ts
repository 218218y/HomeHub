import { expect, test } from '@playwright/test';
import { settledBox } from './support/settled';
import { demoMaps } from '../apps/web/src/demo';
import { emptySnapshot } from '../packages/api-contracts';
import type { SavedLivingKitchen, Snapshot } from '../packages/api-contracts';
import { answerQuestion, device, mockBridge, openShortcutEditor, zoneFixture } from './support/dreame-page';

test('the stage details stay beside the map when the temporary zone is drawn on it', async ({ page }) => {
  await zoneFixture(page);
  await page.goto('/');
  const dialog = await openShortcutEditor(page);
  await dialog.getByRole('button', { name: 'Kitchen', exact: true }).click();
  const body = dialog.locator('.native-plan-stage-card-body');
  await expect(body.locator('.native-zone-preview')).toHaveCount(1);
  const map = (await body.locator('.shortcut-map-preview').boundingBox())!;
  const rooms = (await body.locator('.native-plan-room-list').boundingBox())!;
  expect(Math.abs(rooms.y - map.y)).toBeLessThan(2);
  expect(rooms.x).toBeGreaterThanOrEqual(map.x + map.width);
});

test('a saved area has no private cleaning controls and uses the shared map ledger', async ({ page }) => {
  const floor = { id: 'main', name: 'Main floor', revision: 'v2' };
  await mockBridge(page, {
    activeMap: floor.id,
    maps: [floor],
    coordinationArmed: true,
    mapHoldReady: true,
    coordinationUpdatedAt: Date.now(),
  });
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({ json: { ...demoMaps.main, revision: floor.revision, deviceId: device.id, noGo: [] } }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/main/view', route => route.fulfill({ json: null }));
  const area: SavedLivingKitchen = {
    format: 2,
    id: 'fixture',
    name: 'Table',
    mode: 'mop',
    sweepPasses: 1,
    settings: { route: 'slow', wetness: 22 },
    baseSignature: 'fixture-map',
    strategy: null,
    calibration: { revision: 'v1', roomIds: [63], tableExclusion: [130, 100, 430, 400], marginMm: 20, mopPasses: 2 },
  };
  await page.route('**/api/v1/devices/test-robot/maps/main/exclusion-plans', route => route.fulfill({ json: [area] }));
  await page.route('**/api/v1/devices/test-robot/maps/main/exclusion-run', route => {
    expect(route.request().method()).toBe('GET');
    return route.fulfill({ json: { phase: 'idle', restriction: 'inactive' } });
  });
  const sent: unknown[] = [];
  await page.route('**/api/v1/commands', route => {
    const body = route.request().postDataJSON();
    sent.push(body.command);
    return route.fulfill({ json: { id: body.id, status: 'submitted' } });
  });
  await page.goto('/');
  const panel = page.getByRole('region', { name: 'Temporary no-go area' });
  const tile = panel.locator('.plan-shortcut-tile');
  // One row by default: the switch, and the chosen area that opens its options.
  await expect(tile).toHaveCount(0);
  await panel.getByRole('button', { name: `Temporary area options: ${area.name}` }).click();
  await expect(tile).toContainText(area.name);
  await expect(panel.getByRole('button', { name: 'Start cleaning' })).toHaveCount(0);
  await expect(panel.getByRole('combobox')).toHaveCount(0);
  await panel.getByRole('button', { name: 'Add temporary no-go' }).click();
  await expect
    .poll(() => sent)
    .toEqual([
      { kind: 'coordinatedShortcut', floor: 'main', revision: 'v2', shortcut: area, overrides: {}, mapOnly: true },
    ]);
});

test('the saved area remains visible while the active floor is being reverified', async ({ page }) => {
  const floor = { id: 'main', name: 'Main floor', revision: 'live-map' };
  const snapshot: Snapshot = {
    ...emptySnapshot,
    connection: 'online',
    phase: 'docked',
    device,
    activeMap: null,
    maps: [floor],
    modes: ['sweep'],
    mode: 'sweep',
  };
  await mockBridge(page, snapshot);
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({ json: { ...demoMaps.main, revision: floor.revision, deviceId: device.id } }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/main/view', route => route.fulfill({ json: null }));
  await page.route('**/api/v1/devices/test-robot/maps/main/exclusion-run', route =>
    route.fulfill({ json: { phase: 'idle', restriction: 'inactive' } }),
  );
  const area: SavedLivingKitchen = {
    format: 2,
    id: 'fixture',
    name: 'Table',
    mode: 'mop',
    sweepPasses: 1,
    settings: { route: 'slow', wetness: 22 },
    baseSignature: 'fixture-map',
    strategy: null,
    calibration: {
      revision: 'live-map',
      roomIds: [1],
      tableExclusion: [130, 100, 430, 400],
      marginMm: 20,
      mopPasses: 2,
    },
  };
  await page.route('**/api/v1/devices/test-robot/maps/main/exclusion-plans', route => route.fulfill({ json: [area] }));
  let confirmMap = false;
  await page.route('**/api/v1/devices/test-robot/map-refresh', route => {
    expect(route.request().method()).toBe('POST');
    if (confirmMap) snapshot.activeMap = floor.id;
    return route.fulfill({ json: { status: confirmMap ? 'confirmed' : 'unconfirmed' } });
  });
  await page.goto('/');
  const panel = page.getByRole('region', { name: 'Temporary no-go area' });
  const options = panel.getByRole('button', { name: 'Temporary area options: Table' });
  await options.click();
  const publish = (next: Snapshot) =>
    page.evaluate(
      value =>
        window.dispatchEvent(
          new MessageEvent('mock-drive-snapshot', {
            data: JSON.stringify(value),
          }),
        ),
      next,
    );
  const refresh = page.getByRole('button', { name: 'Refresh map from robot', exact: true });
  await expect(refresh).toBeVisible();
  await expect(options).toHaveAttribute('aria-expanded', 'true');
  await expect(panel.getByRole('button', { name: 'Add temporary no-go' })).toBeDisabled();
  await refresh.click();
  await expect(
    page.getByText('Saved maps are available. The robot has not yet confirmed which map is active.', { exact: true }),
  ).toBeVisible();
  await expect(options).toHaveAttribute('aria-expanded', 'true');
  await expect(panel.getByRole('button', { name: 'Add temporary no-go' })).toBeDisabled();
  confirmMap = true;
  await refresh.click();
  await expect(page.getByText('The active map was confirmed.', { exact: true })).toBeVisible();
  await expect(refresh).toBeEnabled();
  await expect(panel.getByRole('button', { name: 'Add temporary no-go' })).toBeEnabled();
  await publish({ ...snapshot, activeMap: null, maps: [] });
  await expect(refresh).toBeVisible();
  await expect(options).toHaveAttribute('aria-expanded', 'true');
  await expect(panel.getByRole('button', { name: 'Add temporary no-go' })).toBeDisabled();
});

test('a verified map hold separates native Start and Stop from removal', async ({ page }) => {
  const floor = { id: 'main', name: 'Main floor', revision: 'v1' };
  const snapshot: Snapshot = {
    ...emptySnapshot,
    connection: 'online',
    phase: 'docked',
    device,
    activeMap: floor.id,
    maps: [floor],
    coordinationArmed: true,
    mapHoldReady: true,
    coordinationUpdatedAt: Date.now(),
  };
  await mockBridge(page, snapshot);
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({
      json: {
        ...demoMaps.main,
        revision: floor.revision,
        deviceId: device.id,
        noGo: [],
      },
    }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/main/view', route => route.fulfill({ json: null }));
  const shortcut: SavedLivingKitchen = {
    format: 2,
    id: 'fixture',
    name: 'Table',
    mode: 'mop',
    sweepPasses: 1,
    settings: { route: 'slow' },
    baseSignature: 'fixture-map',
    strategy: null,
    calibration: { revision: 'v1', roomIds: [1], tableExclusion: [130, 100, 430, 400], marginMm: 20, mopPasses: 2 },
  };
  await page.route('**/api/v1/devices/test-robot/maps/main/exclusion-plans', route =>
    route.fulfill({ json: [shortcut] }),
  );
  let status = 'idle';
  await page.route('**/api/v1/devices/test-robot/maps/main/exclusion-run', route => {
    expect(route.request().method()).toBe('GET');
    if (status === 'unavailable') return route.fulfill({ status: 503 });
    return route.fulfill({ json: { phase: status, floor: 'main', restriction: 'inactive', levelOverrides: true } });
  });
  const sent: unknown[] = [];
  const recoveryTargets: unknown[] = [];
  await page.route('**/api/v1/commands', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    const body = route.request().postDataJSON();
    sent.push(body.command);
    if (body.expectedHold) recoveryTargets.push(body.expectedHold);
    return route.fulfill({ json: { id: body.id, status: body.command.mapOnly ? 'submitted' : 'accepted' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Add temporary no-go' }).click();
  await expect
    .poll(() => sent)
    .toEqual([
      {
        kind: 'coordinatedShortcut',
        floor: floor.id,
        revision: floor.revision,
        shortcut,
        overrides: {},
        mapOnly: true,
      },
    ]);
  const held: Snapshot = {
    ...snapshot,
    exclusionBusy: true,
    workActive: false,
    sharedRun: {
      id: 'shared-hold',
      state: 'review',
      stage: 0,
      total: 1,
      controlPaused: false,
      mapHold: 'held',
      nativeHoldControl: true,
      mapHeld: true,
    },
  };
  const publish = (value: Snapshot) =>
    page.evaluate(
      next =>
        window.dispatchEvent(
          new MessageEvent('mock-drive-snapshot', {
            data: JSON.stringify({ ...next, coordinationUpdatedAt: Date.now() }),
          }),
        ),
      value,
    );
  await publish(held);
  const holds = page.getByText('You can clean around it', { exact: false });
  await expect(holds).toBeVisible();
  // The area is told and removed beside the map. The other pages do not repeat it.
  for (const name of ['Dock station', 'Cleaning history', 'Schedules', 'Photos', 'Settings', 'Dashboard']) {
    await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
    const shown = name === 'Dashboard' ? 1 : 0;
    await expect(holds).toHaveCount(shown);
    await expect(page.getByRole('button', { name: 'Remove temporary no-go' })).toHaveCount(shown);
  }
  await page.locator('.action-group').getByRole('button', { name: 'Start cleaning', exact: true }).click();
  await expect.poll(() => sent[1]).toEqual({ kind: 'start' });
  await publish({ ...held, phase: 'cleaning', cleaningJob: true, workActive: true, canCancel: true });
  await page.locator('.action-group').getByRole('button', { name: 'Stop cleaning', exact: true }).click();
  await expect.poll(() => sent[2]).toEqual({ kind: 'stop' });
  await page.getByRole('button', { name: 'Remove temporary no-go' }).click();
  await expect.poll(() => sent[3]).toEqual({ kind: 'removeMapHold', run: 'shared-hold' });
  await publish({
    ...held,
    shortcutReview: true,
    sharedRun: { ...held.sharedRun!, state: 'cancel_review', mapHold: 'removing' },
  });
  await page.getByRole('button', { name: 'Cleaning ended, remove the no-go' }).click();
  await answerQuestion(page, 'Confirm that the shortcut ended', 'Confirm');
  await expect.poll(() => recoveryTargets).toEqual(['shared-hold']);
  expect(sent[4]).toEqual({ kind: 'stop' });
  status = 'unavailable';
  await publish({ ...snapshot, exclusionBusy: false });
  const add = page.getByRole('button', { name: 'Add temporary no-go' });
  await expect(page.getByText(/Cannot read the temporary zone status/)).toBeVisible({ timeout: 15_000 });
  await expect(add).toBeDisabled();
  // It opens again by itself once the state is read.
  status = 'idle';
  await expect(add).toBeEnabled({ timeout: 15_000 });
  await expect(page.getByText(/Cannot read the temporary zone status/)).toHaveCount(0);
  expect(sent).toHaveLength(5);
});

test('temporary no-go progress leaves by itself while a refusal waits to be acknowledged', async ({ page }) => {
  const floor = { id: 'main', name: 'Main floor', revision: 'v1' };
  const snapshot: Snapshot = {
    ...emptySnapshot,
    connection: 'online',
    phase: 'docked',
    device,
    activeMap: floor.id,
    maps: [floor],
    coordinationArmed: true,
    mapHoldReady: true,
    coordinationUpdatedAt: Date.now(),
  };
  await page.clock.install();
  await mockBridge(page, snapshot);
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({
      json: {
        ...demoMaps.main,
        revision: floor.revision,
        deviceId: device.id,
        noGo: [],
      },
    }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/main/view', route => route.fulfill({ json: null }));
  const shortcut: SavedLivingKitchen = {
    format: 2,
    id: 'fixture',
    name: 'Table',
    mode: 'mop',
    sweepPasses: 1,
    settings: { route: 'slow' },
    baseSignature: 'fixture-map',
    strategy: null,
    calibration: { revision: 'v1', roomIds: [1], tableExclusion: [130, 100, 430, 400], marginMm: 20, mopPasses: 2 },
  };
  await page.route('**/api/v1/devices/test-robot/maps/main/exclusion-plans', route =>
    route.fulfill({ json: [shortcut] }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/main/exclusion-run', route =>
    route.fulfill({ json: { phase: 'idle', restriction: 'inactive', levelOverrides: true } }),
  );
  let refuse = false;
  await page.route('**/api/v1/commands', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    const body = route.request().postDataJSON();
    return route.fulfill(
      refuse ? { status: 422 } : { json: { id: body.id, status: body.command.mapOnly ? 'submitted' : 'accepted' } },
    );
  });
  await page.route('**/api/v1/commands/*', route => route.fulfill({ status: 404 }));
  const publish = (value: Snapshot) =>
    page.evaluate(
      next =>
        window.dispatchEvent(
          new MessageEvent('mock-drive-snapshot', {
            data: JSON.stringify({ ...next, coordinationUpdatedAt: Date.now() }),
          }),
        ),
      value,
    );
  const notice = page.locator('.dreame-notices .operation-toast');
  await page.goto('/');
  await page.getByRole('button', { name: 'Add temporary no-go' }).click();
  await expect(notice).toHaveCount(1);
  await page.clock.fastForward(5500);
  await expect(notice).toHaveCount(0);
  const held: Snapshot = {
    ...snapshot,
    exclusionBusy: true,
    workActive: false,
    sharedRun: {
      id: 'shared-hold',
      state: 'review',
      stage: 0,
      total: 1,
      controlPaused: false,
      mapHold: 'held',
      nativeHoldControl: true,
      mapHeld: true,
    },
  };
  await publish(held);
  await page.getByRole('button', { name: 'Remove temporary no-go' }).click();
  await expect(notice).toHaveCount(1);
  await page.clock.fastForward(5500);
  await expect(notice).toHaveCount(0);
  refuse = true;
  await publish(held);
  await page.getByRole('button', { name: 'Remove temporary no-go' }).click();
  await expect(notice).toHaveCount(1);
  await page.clock.fastForward(20000);
  await expect(notice).toHaveCount(1);
});

test('a saved area can be included in normal independent passes without private cleaning settings', async ({
  page,
}) => {
  const floor = { id: 'main', name: 'Main floor', revision: 'v1' };
  await mockBridge(page, {
    activeMap: floor.id,
    maps: [floor],
    phase: 'docked',
    mode: 'sweepThenMop',
    modes: ['sweep', 'mop', 'sweepThenMop'],
    coordinationArmed: true,
    coordinationUpdatedAt: Date.now(),
    coordinatedPlansAvailable: true,
    coordinatedPlansReady: true,
    regularAreaReady: true,
    mapHoldReady: true,
    deviceSettings: { customizedCleaning: false },
    workActive: false,
  });
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({ json: { ...demoMaps.main, revision: floor.revision, deviceId: device.id, noGo: [] } }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/main/view', route => route.fulfill({ json: null }));
  const area: SavedLivingKitchen = {
    format: 2,
    id: 'table-area',
    name: 'Table',
    mode: 'mop',
    sweepPasses: 2,
    settings: { route: 'slow' },
    baseSignature: 'fixture',
    strategy: null,
    calibration: { revision: 'older', roomIds: [63], tableExclusion: [130, 100, 430, 400], marginMm: 20, mopPasses: 2 },
  };
  await page.route('**/api/v1/devices/test-robot/maps/main/exclusion-plans', route => route.fulfill({ json: [area] }));
  await page.route('**/api/v1/devices/test-robot/maps/main/exclusion-run', route =>
    route.fulfill({ json: { phase: 'idle', restriction: 'inactive' } }),
  );
  const sent: Record<string, unknown>[] = [];
  await page.route('**/api/v1/commands', route => {
    const body = route.request().postDataJSON();
    sent.push(body.command);
    return route.fulfill({ json: { id: body.id, status: 'submitted' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Separate vacuum and mop passes', exact: true }).click();
  await page.getByRole('button', { name: 'Temporary area options' }).click();
  const choose = page.getByRole('button', { name: 'Include in next coordinated cleaning' });
  await choose.click();
  await expect(choose).toHaveAttribute('aria-pressed', 'true');
  await page.locator('.action-group').getByRole('button', { name: 'Start cleaning', exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({
    kind: 'coordinatedClean',
    floor: floor.id,
    plan: { area, mode: 'sweepThenMop', sweepPasses: 1, mopPasses: 2, target: { scope: 'all' } },
  });
});

test('area editor draws and saves geometry, then applies and removes only the area', async ({ page }) => {
  const floor = { id: 'main', name: 'Main floor', revision: 'v1' };
  await mockBridge(page, { activeMap: floor.id, maps: [floor], phase: 'idle', workActive: false });
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({ json: { ...demoMaps.main, revision: floor.revision, deviceId: device.id, noGo: [] } }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/main/view', route => route.fulfill({ json: null }));
  let saved: SavedLivingKitchen[] = [];
  const writes: unknown[] = [];
  const starts: unknown[] = [];
  let phase = 'idle',
    restriction = 'inactive';
  await page.route('**/api/v1/devices/test-robot/maps/main/exclusion-plans', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: saved });
    const body = route.request().postDataJSON();
    writes.push(body);
    expect(body).toEqual({
      action: 'saveZone',
      revision: 'v1',
      bounds: expect.any(Array),
      marginMm: 20,
      previous: null,
      name: 'Table',
    });
    saved = [
      {
        id: 'saved-plan',
        format: 2,
        name: body.name,
        mode: 'sweep',
        settings: {},
        strategy: null,
        baseSignature: 'sig',
        calibration: {
          revision: body.revision,
          roomIds: [1],
          tableExclusion: body.bounds,
          marginMm: body.marginMm,
          mopPasses: 1,
        },
      },
    ];
    return route.fulfill({ json: { preview: null, saved } });
  });
  await page.route('**/api/v1/devices/test-robot/maps/main/exclusion-run', route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      starts.push(body);
      phase = body.action === 'apply' ? 'held' : 'idle';
      restriction = body.action === 'apply' ? 'active' : 'inactive';
    }
    return route.fulfill({ json: { phase, restriction, floor: 'main', plan: 'saved-plan' } });
  });
  await page.goto('/');
  // With no saved area, the switch opens the editor to define one.
  await page.getByRole('button', { name: 'Add temporary no-go' }).click();
  const dialog = page.getByRole('dialog', { name: 'Temporary no-go area' });
  await dialog.getByLabel('Area name').fill('Table');
  await dialog.getByLabel('Extra clearance around exclusion (mm)').fill('20');
  await expect(dialog.getByLabel('Vacuum passes')).toHaveCount(0);
  const surface = await settledBox(dialog.locator('.map-canvas'));
  await page.mouse.move(surface.x + surface.width * 0.35, surface.y + surface.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(surface.x + surface.width * 0.65, surface.y + surface.height * 0.6, { steps: 5 });
  await page.mouse.up();
  const save = dialog.getByRole('button', { name: 'Save area' });
  await expect(save).toBeEnabled();
  const area = dialog.locator('[data-area-body="exclusion"]');
  await area.focus();
  await area.press('ArrowLeft');
  await save.click();
  await expect(dialog).not.toBeVisible();
  expect(writes).toHaveLength(1);
  expect(starts).toEqual([]);
  await page.getByRole('button', { name: 'Temporary area options' }).click();
  const tile = page.locator('.plan-shortcut-tile');
  await expect(tile).toContainText('Table');
  await page.getByRole('button', { name: 'Add temporary no-go' }).click();
  await expect(tile).toContainText('Temporary exclusion active');
  await page.getByRole('button', { name: 'Remove temporary no-go' }).click();
  await expect(tile).toContainText('Temporary exclusion inactive');
  expect(starts).toEqual([
    { id: 'saved-plan', action: 'apply', expected: saved[0] },
    { id: 'saved-plan', action: 'remove' },
  ]);
});

test('verified shortcut cancellation unlocks controls after restoration without docking or reloading', async ({
  page,
}) => {
  const floor = { id: 'main', name: 'Main floor', revision: 'v1' };
  const snapshot: Partial<Snapshot> = {
    activeMap: floor.id,
    maps: [floor],
    phase: 'idle',
    workActive: false,
    mode: 'sweep',
    modes: ['sweep', 'mop'],
    suction: 'standard',
    suctionLevels: ['quiet', 'standard', 'strong', 'turbo'],
  };
  await mockBridge(page, snapshot, '0.2.7');
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({ json: { ...demoMaps.main, revision: floor.revision, deviceId: device.id, noGo: [] } }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/main/view', route => route.fulfill({ json: null }));
  const entry: SavedLivingKitchen = {
    id: 'saved-plan',
    format: 2,
    name: 'Rooms minus table',
    mode: 'mop',
    sweepPasses: 1,
    settings: { suction: 'strong', route: 'slow' },
    strategy: null,
    baseSignature: 'sig',
    calibration: {
      revision: floor.revision,
      roomIds: [1, 5],
      tableExclusion: [100, 100, 300, 300],
      marginMm: 0,
      mopPasses: 2,
    },
  };
  await page.route('**/api/v1/devices/test-robot/maps/main/exclusion-plans', route => route.fulfill({ json: [entry] }));
  let phase = 'sweeping';
  let restriction = 'active';
  const commands: unknown[] = [];
  await page.route('**/api/v1/devices/test-robot/maps/main/exclusion-run', route => {
    if (route.request().method() === 'POST') {
      phase = 'sweeping';
      restriction = 'active';
    }
    return route.fulfill({ json: { phase, restriction, floor: 'main', plan: entry.id, levelOverrides: true } });
  });
  await page.route('**/api/v1/commands', route => {
    const body = route.request().postDataJSON();
    commands.push(body.command);
    phase = 'restoring';
    restriction = 'unknown';
    return route.fulfill({ json: { id: body.id, status: 'verified' } });
  });
  const publishLock = (exclusionBusy: boolean) =>
    page.evaluate(
      value => {
        window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(value) }));
      },
      { ...emptySnapshot, connection: 'online', device, ...snapshot, exclusionBusy },
    );
  await page.goto('/');
  const tile = page.locator('.plan-shortcut-tile');
  const start = page.getByRole('button', { name: 'Add temporary no-go', exact: true });
  await expect(page.locator('.plan-run-status')).toContainText('Vacuuming stage');
  await publishLock(true);
  await expect(
    page.getByText('A cleaning shortcut is running or its map is being restored.', { exact: false }),
  ).toBeVisible();
  await expect(page.locator('.action-group .primary-button')).toBeDisabled();
  await page.locator('.plan-card').getByRole('button', { name: 'Stop and cancel', exact: true }).click();
  await expect.poll(() => commands).toEqual([{ kind: 'stop' }]);
  await expect(page.locator('.plan-run-status')).toContainText('Restoring original map restrictions');
  await expect(start).toBeDisabled();
  phase = 'interrupted';
  restriction = 'inactive';
  await publishLock(false);
  await expect(page.locator('.plan-run-status')).toContainText('Plan interrupted; original restrictions verified');
  await expect(start).toBeEnabled();
  await page.getByRole('button', { name: 'Temporary area options' }).click();
  await expect(tile.getByRole('button', { name: 'Edit area Rooms minus table', exact: true })).toBeEnabled();
  await expect(page.locator('.action-group .primary-button')).toBeEnabled();
  expect(commands).toEqual([{ kind: 'stop' }]);
});
