import { expect, test } from '@playwright/test';
import releaseManifest from '../package.json' with { type: 'json' };
import type { Page } from '@playwright/test';
import { emptySnapshot } from '../packages/api-contracts';
import type { NativeShortcutDetail, NativeShortcutEdit, SavedLivingKitchen, Snapshot } from '../packages/api-contracts';
import { demoMaps } from '../apps/web/src/demo';
import { selectMaps, driveTargetMap } from '../apps/web/src/mapSelection';

const device = { id: 'test-robot', name: 'Test robot', model: 'L20', firmware: 'test' };

async function mockBridge(page: Page, snapshot: Partial<Snapshot> = {}, engineVersion?: string) {
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    localStorage.setItem('dreame.lang', 'en');
    window.EventSource = class {
      onmessage?: (event: MessageEvent) => void;
      forward = (event: Event) => this.onmessage?.(event as MessageEvent);
      constructor() {
        window.addEventListener('mock-drive-snapshot', this.forward);
      }
      close() {
        window.removeEventListener('mock-drive-snapshot', this.forward);
      }
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'test',
        engineVersion,
        devices: [device],
        snapshot: { ...emptySnapshot, connection: 'online', phase: 'docked', device, ...snapshot },
      },
    }),
  );
}

// The full shortcut screen is opened from the cleaning shortcuts section.
async function openShortcutEditor(page: Page) {
  await page.getByRole('button', { name: 'Cleaning shortcuts' }).click();
  await page.getByRole('button', { name: 'Edit shortcuts' }).click();
  return page.getByRole('dialog', { name: 'Native Dreame shortcuts' });
}

// Every start is approved in its own dialog.
const approval = (page: Page) => page.getByRole('dialog', { name: 'Start this shortcut?' });
async function startShortcut(page: Page, button = 'Start') {
  await page.getByRole('button', { name: 'Start shortcut', exact: true }).click();
  await approval(page).getByRole('button', { name: button, exact: true }).click();
}

// Tests of individual settings explicitly open all available groups. The
// dedicated group-navigation test below exercises the default compact view.
async function expandRobotSettings(page: Page) {
  // All callers use a connected mock robot. Wait for its session before checking
  // optional capabilities; never select an arbitrary copy of a duplicated panel.
  await expect(page.locator('.voice-settings-column > .voice-settings')).toHaveCount(1);
  const panel = page.getByRole('region', { name: 'Robot settings', exact: true });
  await expect(panel).toHaveCount(1);
  const expand = panel.getByRole('button', { name: 'Expand all settings', exact: true });
  if ((await expand.isVisible()) && (await expand.isEnabled())) await expand.click();
}

test('native shortcuts display the cloud sequence and refresh app-side edits without dispatching', async ({ page }) => {
  const floor = { id: '7', name: 'Main floor', revision: 'native-map' };
  await mockBridge(page, { activeMap: floor.id, maps: [floor] });
  await page.route('**/api/v1/maps/7?*', route =>
    route.fulfill({
      json: {
        ...demoMaps.main,
        id: floor.id,
        revision: floor.revision,
        deviceId: device.id,
      },
    }),
  );
  let detail: NativeShortcutDetail = {
    shortcut: { id: 32, name: 'TRY', activity: 'idle' },
    mapId: '7',
    revision: 'a'.repeat(64),
    trialStart: false,
    tasks: [
      [{ roomId: 1, mode: 'sweep', passes: 1, suction: 'standard', wetness: null, route: null }],
      [{ roomId: 2, mode: 'mop', passes: 2, suction: 'standard', wetness: 32, route: 'slow' }],
    ],
  };
  const writes: string[] = [];
  page.on('request', request => {
    if (request.method() !== 'GET') writes.push(request.method());
  });
  let startBlocked = false;
  await page.route('**/api/v1/devices/test-robot/native-shortcuts', route =>
    route.fulfill({
      json: {
        status: 'online',
        shortcuts: [detail.shortcut],
        startBlocked,
      },
    }),
  );
  let detailUnavailable = false;
  let conflictingDetail = false;
  await page.route('**/api/v1/devices/test-robot/native-shortcuts/32', route =>
    detailUnavailable
      ? route.fulfill({ status: 503 })
      : route.fulfill({
          json: conflictingDetail
            ? { ...detail, shortcut: { ...detail.shortcut, name: 'Changed between reads' } }
            : detail,
        }),
  );
  const preload = page.waitForResponse(response =>
    new URL(response.url()).pathname.endsWith('/test-robot/native-shortcuts'),
  );
  await page.goto('/');
  expect((await preload).ok()).toBe(true);
  const dialog = await openShortcutEditor(page);
  await dialog.getByRole('button', { name: 'TRY' }).click();
  // The redesigned preview uses stage articles, room cards and individual
  // setting chips. Verify their association, not a concatenated text string.
  const firstStage = dialog.getByRole('article', { name: 'Stage 1', exact: true });
  const secondStage = dialog.getByRole('article', { name: 'Stage 2', exact: true });
  await expect(dialog.getByRole('article')).toHaveCount(2);
  const vacuumRoom = firstStage.locator('.native-plan-room-card');
  const mopRoom = secondStage.locator('.native-plan-room-card');
  await expect(vacuumRoom.getByText('Living room', { exact: true })).toBeVisible();
  await expect(vacuumRoom.getByText('Vacuum', { exact: true })).toBeVisible();
  await expect(vacuumRoom.getByText('×1', { exact: true })).toBeVisible();
  await expect(vacuumRoom.getByText('Standard', { exact: true })).toBeVisible();
  await expect(mopRoom.getByText('Kitchen', { exact: true })).toBeVisible();
  await expect(mopRoom.getByText('Mop', { exact: true })).toBeVisible();
  await expect(mopRoom.getByText('×2', { exact: true })).toBeVisible();
  await expect(mopRoom.getByText('Mop wetness 32', { exact: true })).toBeVisible();
  await expect(mopRoom.getByText('Intensive & slow', { exact: true })).toBeVisible();
  await expect(firstStage.locator('[data-room-shape][data-selected="true"]')).toHaveCount(1);
  await expect(firstStage.locator('[data-room-shape="1"]')).toHaveAttribute('data-selected', 'true');
  await expect(secondStage.locator('[data-room-shape][data-selected="true"]')).toHaveCount(1);
  await expect(secondStage.locator('[data-room-shape="2"]')).toHaveAttribute('data-selected', 'true');
  await expect(dialog.getByRole('button', { name: 'Start shortcut' })).toHaveCount(0);
  detail = {
    ...detail,
    shortcut: { ...detail.shortcut, name: 'Edited in app' },
    startSupported: true,
    tasks: [[{ roomId: 3, mode: 'sweepThenMop', passes: 2, suction: 'turbo', wetness: 22, route: 'standard' }]],
    revision: 'b'.repeat(64),
  };
  await dialog.getByRole('button', { name: 'Refresh shortcuts' }).click();
  await expect(dialog.getByRole('heading', { name: 'Edited in app' })).toBeVisible();
  await expect(secondStage).toHaveCount(0);
  await expect(firstStage.locator('.native-plan-room-card').getByText('Dining room', { exact: true })).toBeVisible();
  await expect(firstStage.locator('[data-room-shape][data-selected="true"]')).toHaveCount(1);
  await expect(firstStage.locator('[data-room-shape="3"]')).toHaveAttribute('data-selected', 'true');
  const start = dialog.getByRole('button', { name: 'Start shortcut' });
  await expect(start).toBeEnabled();
  conflictingDetail = true;
  await dialog.getByRole('button', { name: 'Refresh shortcuts' }).click();
  await expect(dialog.getByRole('alert')).toContainText('may be stale');
  await expect(dialog.getByRole('heading', { name: 'Edited in app' })).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Changed between reads' })).toHaveCount(0);
  await expect(start).toBeDisabled();
  conflictingDetail = false;
  await dialog.getByRole('button', { name: 'Refresh shortcuts' }).click();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(dialog.locator('.native-shortcut-detail')).toHaveAttribute('aria-busy', 'false');
  await expect(start).toBeEnabled();
  startBlocked = true;
  await dialog.getByRole('button', { name: 'Refresh shortcuts' }).click();
  await expect(dialog.getByText('The previous start is still unresolved', { exact: false })).toBeVisible();
  await expect(start).toBeDisabled();
  startBlocked = false;
  detail = { ...detail, shortcut: { ...detail.shortcut, name: 'Edited while away' }, revision: 'c'.repeat(64) };
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Reflect.deleteProperty(document, 'hidden');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(dialog.getByRole('heading', { name: 'Edited while away' })).toBeVisible();
  detailUnavailable = true;
  await dialog.getByRole('button', { name: 'Refresh shortcuts' }).click();
  await expect(dialog.getByRole('alert')).toContainText('may be stale');
  await expect(dialog.getByRole('heading', { name: 'Edited while away' })).toBeVisible();
  await expect(start).toBeDisabled();
  expect(writes).toEqual([]);
});

for (const rotation of [0, 90, 180, 270]) {
  test(`native shortcut map is shown at the angle chosen for the main map (${rotation}°)`, async ({ page }) => {
    const floor = { id: '7', name: 'Main floor', revision: 'native-map' };
    await mockBridge(page, { activeMap: floor.id, maps: [floor] });
    await page.addInitScript(
      angle =>
        localStorage.setItem(
          'dreame.mapView.test-robot.7',
          JSON.stringify({ zoom: 1, offset: [0, 0], rotation: angle }),
        ),
      rotation,
    );
    await page.route('**/api/v1/maps/7?*', route =>
      route.fulfill({
        json: {
          ...demoMaps.main,
          id: floor.id,
          revision: floor.revision,
          deviceId: device.id,
        },
      }),
    );
    const detail: NativeShortcutDetail = {
      shortcut: { id: 32, name: 'TRY', activity: 'idle' },
      mapId: '7',
      revision: 'a'.repeat(64),
      trialStart: false,
      tasks: [
        [
          { roomId: 1, mode: 'sweep', passes: 1, suction: 'standard', wetness: null, route: null },
          { roomId: 2, mode: 'sweep', passes: 1, suction: 'standard', wetness: null, route: null },
        ],
      ],
    };
    await page.route('**/api/v1/devices/test-robot/native-shortcuts', route =>
      route.fulfill({
        json: {
          status: 'online',
          shortcuts: [detail.shortcut],
          startBlocked: false,
        },
      }),
    );
    await page.route('**/api/v1/devices/test-robot/native-shortcuts/32', route => route.fulfill({ json: detail }));
    await page.goto('/');
    const rooms = [1, 2, 3, 4];
    const center = (scope: ReturnType<Page['locator']>, id: number) =>
      scope
        .locator(`[data-room-shape="${id}"]`)
        .first()
        .evaluate(element => {
          const box = element.getBoundingClientRect();
          return [box.x + box.width / 2, box.y + box.height / 2];
        });
    const mainMap = page.locator('.map-stage');
    await expect(mainMap.locator('[data-room-shape="4"]')).toBeVisible();
    const main = await Promise.all(rooms.map(id => center(mainMap, id)));
    const dialog = await openShortcutEditor(page);
    await dialog.getByRole('button', { name: 'TRY' }).click();
    const preview = dialog.locator('.shortcut-map-preview');
    await expect(preview.locator('[data-room-shape="4"]')).toBeVisible();
    const shown = await Promise.all(rooms.map(id => center(preview, id)));
    // Same angle means the same direction between any two rooms. A mirrored or
    // turned preview reverses at least one of these.
    let compared = 0;
    for (const a of rooms.keys())
      for (const b of rooms.keys()) {
        if (a >= b) continue;
        for (const axis of [0, 1]) {
          const expected = main[b][axis] - main[a][axis];
          if (Math.abs(expected) < 12) continue;
          compared++;
          expect(Math.sign(shown[b][axis] - shown[a][axis]), `rooms ${rooms[a]}→${rooms[b]} axis ${axis}`).toBe(
            Math.sign(expected),
          );
        }
      }
    expect(compared).toBeGreaterThanOrEqual(4);
    // Every room is named, not only the rooms of the stage.
    await expect(preview.locator('.room-name')).toHaveCount(demoMaps.main.rooms.length);
  });
}

test('native shortcut starts a combined room program without a trial toggle and can start again after refresh', async ({
  page,
}) => {
  const floor = { id: '7', name: 'Main floor', revision: 'native-map' };
  await mockBridge(page, { activeMap: floor.id, maps: [floor] });
  await page.route('**/api/v1/maps/7?*', route =>
    route.fulfill({ json: { ...demoMaps.main, id: floor.id, revision: floor.revision, deviceId: device.id } }),
  );
  const detail: NativeShortcutDetail = {
    shortcut: { id: 32, name: 'Kitchen', activity: 'idle' },
    mapId: floor.id,
    revision: 'a'.repeat(64),
    startSupported: true,
    tasks: [[{ roomId: 2, mode: 'both', passes: 2, suction: 'turbo', wetness: 22, route: 'standard' }]],
  };
  const sent: unknown[] = [];
  let blocked = false;
  await page.route('**/api/v1/devices/test-robot/native-shortcuts', route =>
    route.fulfill({
      json: {
        status: 'online',
        shortcuts: [detail.shortcut],
        startBlocked: blocked,
        writeSupported: true,
        catalogueRevision: 'b'.repeat(64),
      },
    }),
  );
  await page.route('**/api/v1/devices/test-robot/native-shortcuts/32', route => route.fulfill({ json: detail }));
  await page.route('**/api/v1/commands', route => {
    const { id, command } = route.request().postDataJSON();
    sent.push(command);
    if (command.kind === 'stop') blocked = false;
    else blocked = true;
    return route.fulfill({ json: { id, status: command.kind === 'stop' ? 'verified' : 'accepted' } });
  });
  await page.route('**/api/v1/devices/test-robot/maps/7/exclusion-plans', route => route.fulfill({ json: [] }));
  page.on('dialog', dialog => dialog.accept());
  await page.goto('/');
  const dialog = await openShortcutEditor(page);
  await dialog.getByRole('button', { name: 'Kitchen', exact: true }).click();
  const start = dialog.getByRole('button', { name: 'Start shortcut', exact: true });
  await startShortcut(page);
  await expect(start).toBeDisabled();
  await dialog.getByRole('button', { name: 'Stop and check', exact: true }).click();
  await expect(start).toBeEnabled();
  await expect(dialog.getByRole('button', { name: 'Create shortcut' })).toBeEnabled();
  const requested = {
    kind: 'startNativeShortcut',
    shortcutId: 32,
    mapId: floor.id,
    mapRevision: floor.revision,
    revision: detail.revision,
  };
  expect(sent).toEqual([requested, { kind: 'stop' }]);
  await startShortcut(page);
  await expect(dialog.getByRole('button', { name: 'Stop and check', exact: true })).toBeVisible();
  expect(sent).toEqual([requested, { kind: 'stop' }, requested]);
});

test('deleting a native shortcut requires confirmation and refreshes the verified catalogue', async ({ page }) => {
  const floor = { id: '7', name: 'Main floor', revision: 'native-map' };
  const detail = {
    shortcut: { id: 32, name: 'Kitchen', activity: 'idle' },
    mapId: floor.id,
    revision: 'a'.repeat(64),
    tasks: null,
    startSupported: false,
  };
  await mockBridge(page, { phase: 'docked', activeMap: floor.id, maps: [floor] });
  await page.route('**/api/v1/maps/7?*', route =>
    route.fulfill({ json: { ...demoMaps.main, ...floor, deviceId: device.id } }),
  );
  let deleted = false;
  const edits: unknown[] = [];
  await page.route('**/api/v1/devices/test-robot/native-shortcuts', route => {
    if (route.request().method() === 'POST') {
      edits.push(route.request().postDataJSON());
      deleted = true;
      return route.fulfill({ json: { id: 32, status: 'verified', deleted: true } });
    }
    return route.fulfill({
      json: {
        status: 'online',
        shortcuts: deleted ? [] : [detail.shortcut],
        writeSupported: true,
        deleteSupported: true,
        catalogueRevision: 'b'.repeat(64),
      },
    });
  });
  await page.route('**/api/v1/devices/test-robot/native-shortcuts/32', route => route.fulfill({ json: detail }));
  await page.goto('/');
  const panel = await openShortcutEditor(page);
  await panel.getByRole('button', { name: 'Kitchen', exact: true }).click();
  const remove = panel.getByRole('button', { name: 'Delete shortcut' });
  page.once('dialog', dialog => dialog.dismiss());
  await remove.click();
  expect(edits).toEqual([]);
  page.once('dialog', dialog => dialog.accept());
  await remove.click();
  await expect(panel.getByText('The shortcut was deleted from the robot.')).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Kitchen', exact: true })).toHaveCount(0);
  expect(edits).toEqual([
    { operation: 'delete', id: 32, revision: detail.revision, mapId: floor.id, mapRevision: floor.revision },
  ]);
});

// The private shortcut whose exclusion zone a cloud shortcut can clean around.
async function zoneFixture(
  page: Page,
  options: {
    supported?: boolean;
    rejectStart?: boolean;
    failedPreparation?: boolean;
    lostStart?: boolean;
    noGo?: [number, number, number, number][];
    plans?: 'error' | 'none';
    remembered?: { enabled: boolean; plan?: string };
    snapshot?: Partial<Snapshot>;
  } = {},
) {
  const floor = { id: '7', name: 'Main floor', revision: 'native-map' };
  let revision = floor.revision;
  const base: Snapshot = {
    ...emptySnapshot,
    connection: 'online',
    phase: 'docked',
    device,
    activeMap: floor.id,
    maps: [floor],
    coordinationArmed: true,
    mapHoldReady: true,
    ...(options.supported === false ? {} : { mapHoldRelease: true, shortcutProtocol: 2 }),
    coordinationUpdatedAt: Date.now(),
    ...options.snapshot,
  };
  await mockBridge(page, base);
  await page.route('**/api/v1/maps/7?*', route =>
    route.fulfill({
      json: {
        ...demoMaps.main,
        id: floor.id,
        revision,
        deviceId: device.id,
        noGo: options.noGo ?? [],
      },
    }),
  );
  const zone: SavedLivingKitchen = {
    format: 2,
    id: 'zone-table',
    name: 'Table',
    mode: 'mop',
    sweepPasses: 1,
    settings: { route: 'slow' },
    baseSignature: 'fixture-map',
    strategy: null,
    calibration: {
      revision: floor.revision,
      roomIds: [2],
      tableExclusion: [130, 100, 430, 400],
      marginMm: 20,
      mopPasses: 2,
    },
  };
  await page.route('**/api/v1/devices/test-robot/maps/7/exclusion-plans', route =>
    options.plans === 'error'
      ? route.fulfill({ status: 500, json: { error: 'unavailable' } })
      : route.fulfill({ json: options.plans === 'none' ? [] : [zone] }),
  );
  if (options.remembered)
    await page.addInitScript(
      value => localStorage.setItem('dreame.nativeZone.test-robot', JSON.stringify(value)),
      options.remembered,
    );
  const detail: NativeShortcutDetail = {
    shortcut: { id: 32, name: 'Kitchen', activity: 'idle' },
    mapId: floor.id,
    revision: 'a'.repeat(64),
    startSupported: true,
    tasks: [[{ roomId: 2, mode: 'both', passes: 1, suction: 'turbo', wetness: 22, route: 'standard' }]],
  };
  await page.route('**/api/v1/devices/test-robot/native-shortcuts', route =>
    route.fulfill({
      json: {
        status: 'online',
        shortcuts: [detail.shortcut],
        startBlocked: false,
        writeSupported: true,
        catalogueRevision: 'b'.repeat(64),
      },
    }),
  );
  await page.route('**/api/v1/devices/test-robot/native-shortcuts/32', route => route.fulfill({ json: detail }));
  const sent: Record<string, unknown>[] = [];
  const ids: string[] = [];
  await page.route('**/api/v1/commands', route => {
    const { id, command } = route.request().postDataJSON();
    sent.push(command);
    ids.push(id);
    if (options.lostStart && command.kind === 'startNativeShortcut') return route.abort('connectionreset');
    if (options.rejectStart && command.kind === 'startNativeShortcut')
      return route.fulfill({
        status: 409,
        headers: { 'X-HomeHub-Dispatch': 'none' },
        json: { reason: 'mapHoldConflict' },
      });
    if (options.failedPreparation && command.kind === 'startNativeShortcut')
      return route.fulfill({ status: 422, json: { reason: 'nativeStartCheckFailed' } });
    return route.fulfill({ json: { id, status: command.mapOnly ? 'submitted' : 'accepted' } });
  });
  // The hold is published under the id of the request that made it, unless a test says otherwise.
  const publishHeld = (
    held: boolean,
    run = ids[0],
    hold: Partial<NonNullable<Snapshot['sharedRun']>> = { forShortcut: true },
    patch: Partial<Snapshot> = {},
  ) => {
    revision = held ? 'native-map-held' : floor.revision;
    return page.evaluate(
      next =>
        window.dispatchEvent(
          new MessageEvent('mock-drive-snapshot', {
            data: JSON.stringify({ ...next, coordinationUpdatedAt: Date.now() }),
          }),
        ),
      {
        ...base,
        ...patch,
        maps: [{ ...floor, revision }],
        exclusionBusy: false,
        workActive: false,
        sharedRun: {
          id: run,
          state: 'review',
          stage: 0,
          total: 1,
          controlPaused: false,
          mapHold: 'held',
          nativeHoldControl: true,
          mapHeld: true,
          ...hold,
        },
      } satisfies Snapshot,
    );
  };
  const publishFree = () =>
    page.evaluate(
      next =>
        window.dispatchEvent(
          new MessageEvent('mock-drive-snapshot', {
            data: JSON.stringify({ ...next, coordinationUpdatedAt: Date.now() }),
          }),
        ),
      { ...base, sharedRun: null },
    );
  const open = async () => {
    await page.goto('/');
    const dialog = await openShortcutEditor(page);
    await dialog.getByRole('button', { name: 'Kitchen', exact: true }).click();
    return dialog;
  };
  const publish = (patch: Partial<Snapshot>) =>
    page.evaluate(
      next =>
        window.dispatchEvent(
          new MessageEvent('mock-drive-snapshot', {
            data: JSON.stringify({ ...next, coordinationUpdatedAt: Date.now() }),
          }),
        ),
      { ...base, ...patch },
    );
  return { detail, floor, sent, ids, publishHeld, publishFree, publish, open, zone };
}

test('a saved native shortcut retains its map and zone while active-floor verification recovers', async ({ page }) => {
  const { floor, sent } = await zoneFixture(page, { snapshot: { activeMap: null, charging: true } });
  await page.route('**/api/v1/devices/test-robot/maps/7/exclusion-run', route =>
    route.fulfill({ json: { phase: 'idle', restriction: 'inactive' } }),
  );
  await page.goto('/');
  const area = page.getByRole('region', { name: 'Temporary no-go area' });
  await area.getByRole('button', { name: 'Temporary area options: Table' }).click();
  await expect(area.getByRole('button', { name: 'Add temporary no-go' })).toBeDisabled();
  await page.getByRole('button', { name: 'Cleaning shortcuts' }).click();
  await page.locator('.shortcut-run').filter({ hasText: 'Kitchen' }).click();
  const dialog = approval(page);
  await expect(
    dialog.getByText('The linked map is shown. Waiting to verify it is active before starting.'),
  ).toBeVisible();
  await expect(dialog.locator('.shortcut-map-preview:not(.shortcut-map-preview-empty)')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Start', exact: true })).toBeDisabled();
  const snapshot: Snapshot = {
    ...emptySnapshot,
    connection: 'online',
    phase: 'docked',
    device,
    activeMap: floor.id,
    activeMapSource: 'savedCatalogue',
    navigationMap: floor.id,
    maps: [floor],
    charging: true,
    coordinationArmed: true,
    mapHoldReady: true,
    mapHoldRelease: true,
    shortcutProtocol: 2,
    coordinationUpdatedAt: Date.now(),
  };
  await page.evaluate(
    value => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(value) })),
    snapshot,
  );
  await expect(dialog.locator('.native-zone-preview')).toHaveCount(1);
  await expect(dialog.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(area.getByRole('button', { name: 'Add temporary no-go' })).toBeEnabled();
  await expect(page.getByText('Active map verified from the robot catalogue', { exact: true })).toBeVisible();
  expect(sent).toEqual([]);
});

test('a cloud shortcut adds the private shortcut zone first and starts only on the confirmed map', async ({ page }) => {
  const { detail, floor, sent, ids, publishHeld, open, zone } = await zoneFixture(page);
  const dialog = await open();
  const toggle = dialog.getByRole('button', { name: 'Temporary exclusion zone', exact: true });
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByText('once it has evidence the cleaning ended', { exact: false })).toContainText(zone.name);
  await dialog.getByRole('button', { name: 'Start shortcut', exact: true }).click();
  await expect(approval(page)).toContainText(zone.name);
  await expect(approval(page).locator('.native-zone-preview')).toHaveCount(1);
  await approval(page).getByRole('button', { name: 'Start', exact: true }).click();
  await expect
    .poll(() => sent)
    .toEqual([
      {
        kind: 'coordinatedShortcut',
        floor: floor.id,
        revision: floor.revision,
        shortcut: zone,
        overrides: {},
        mapOnly: true,
        releaseAfterCleaning: true,
        native: { request: expect.any(String), shortcutId: 32, stages: 1, revision: detail.revision },
      },
    ]);
  // The shortcut is not started while the zone is still being added.
  await page.waitForTimeout(1200);
  expect(sent).toHaveLength(1);
  await publishHeld(true);
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toEqual({
    kind: 'startNativeShortcut',
    shortcutId: 32,
    mapId: floor.id,
    mapRevision: 'native-map-held',
    revision: detail.revision,
    holdRun: ids[0],
    stages: 1,
  });
  expect(ids[1]).toBe((sent[0].native as { request: string }).request);
  // Removal is the engine's job once the cleaning ends; this page asks for none.
  await page.waitForTimeout(800);
  expect(sent).toHaveLength(2);
});

test('lost start reply under a temporary zone never requests removal or repeats the start while idle', async ({
  page,
}) => {
  const { sent, ids, publishHeld, open } = await zoneFixture(page, { lostStart: true });
  await page.route('**/api/v1/commands/*', route => route.fulfill({ status: 503, json: {} }));
  const dialog = await open();
  await startShortcut(page);
  await expect.poll(() => sent.length).toBe(1);
  await publishHeld(true);
  await expect(dialog.getByText('The shortcut start was not confirmed', { exact: false })).toBeVisible();
  await publishHeld(true);
  expect(sent.map(c => [c.kind, c.run ?? ids[0]])).toEqual([
    ['coordinatedShortcut', ids[0]],
    ['startNativeShortcut', ids[0]],
  ]);
});

test('local execution submits the full native shortcut once without a cloud-ready executor', async ({ page }) => {
  const { detail, floor, open, sent, zone } = await zoneFixture(page, {
    supported: false,
    snapshot: { coordinationArmed: false, mapHoldReady: false, localExecution: true },
  });
  const dialog = await open();
  await dialog.getByRole('button', { name: 'Start shortcut', exact: true }).click();
  await expect(approval(page).locator('.native-zone-preview')).toHaveCount(1);
  await approval(page).getByRole('button', { name: 'Start', exact: true }).click();
  await expect(dialog.getByText('This computer has accepted the cleaning plan.', { exact: true })).toBeVisible();
  expect(sent).toEqual([
    {
      kind: 'coordinatedShortcut',
      floor: floor.id,
      revision: floor.revision,
      shortcut: zone,
      overrides: {},
      mapOnly: true,
      releaseAfterCleaning: true,
      native: { request: expect.any(String), shortcutId: 32, stages: 1, revision: detail.revision },
    },
  ]);
});

test('a proven refusal after applying the zone requests cleanup of that exact hold', async ({ page }) => {
  const { sent, ids, publishHeld, open } = await zoneFixture(page, { rejectStart: true });
  const dialog = await open();
  await startShortcut(page);
  await expect.poll(() => sent.length).toBe(1);
  await publishHeld(true);
  await expect(dialog.getByText('The shortcut was not sent', { exact: false })).toBeVisible();
  await expect(
    dialog.getByText('This action is unavailable under the temporary no-go', { exact: false }),
  ).toBeVisible();
  expect(sent.map(command => command.kind)).toEqual(['coordinatedShortcut', 'startNativeShortcut', 'removeMapHold']);
  expect(sent[1].holdRun).toBe(ids[0]);
  expect(sent[2].run).toBe(ids[0]);
});

test('a native preparation failure retains its reason after the unsent receipt and cleanup', async ({ page }) => {
  const { sent, ids, publishHeld, open } = await zoneFixture(page, { failedPreparation: true });
  await page.route('**/api/v1/commands/*', route =>
    route.fulfill({
      json: {
        id: ids[1],
        status: 'notDispatched',
        kind: 'startNativeShortcut',
      },
    }),
  );
  const dialog = await open();
  await startShortcut(page);
  await expect.poll(() => sent.length).toBe(1);
  await publishHeld(true);
  await expect(
    dialog.getByText('The shortcut, map or robot state could not be verified', { exact: false }),
  ).toBeVisible();
  expect(sent.map(command => command.kind)).toEqual(['coordinatedShortcut', 'startNativeShortcut', 'removeMapHold']);
  expect(sent[2].run).toBe(ids[0]);
});

test('hiding the page invalidates consent even if the same hold is later confirmed', async ({ page }) => {
  const { sent, publishHeld, open } = await zoneFixture(page);
  const dialog = await open();
  await startShortcut(page);
  await expect.poll(() => sent.length).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await publishHeld(true);
  await expect(dialog.getByText('Cancelled before dispatch', { exact: false })).toBeVisible();
  expect(sent.map(command => command.kind)).toEqual(['coordinatedShortcut', 'removeMapHold']);
});

test('the zone can be turned off for a start and the choice is remembered', async ({ page }) => {
  const { detail, floor, sent, open } = await zoneFixture(page);
  const dialog = await open();
  const toggle = dialog.getByRole('button', { name: 'Temporary exclusion zone', exact: true });
  await expect(dialog.locator('.native-zone-preview')).toHaveCount(1);
  await expect(dialog.locator('.native-zone-preview')).toHaveAttribute('width', '340');
  await toggle.click();
  await expect(dialog.locator('.native-zone-preview')).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(dialog.getByText('The shortcut starts on the map as it is.')).toBeVisible();
  await startShortcut(page);
  await expect
    .poll(() => sent)
    .toEqual([
      {
        kind: 'startNativeShortcut',
        shortcutId: 32,
        mapId: floor.id,
        mapRevision: floor.revision,
        revision: detail.revision,
      },
    ]);
  const reopened = await open();
  await expect(reopened.getByRole('button', { name: 'Temporary exclusion zone', exact: true })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
});

const plainStart = (detail: NativeShortcutDetail, floor: { id: string; revision: string }) => [
  {
    kind: 'startNativeShortcut',
    shortcutId: 32,
    mapId: floor.id,
    mapRevision: floor.revision,
    revision: detail.revision,
  },
];

test('another hold is never taken for the one this start asked for', async ({ page }) => {
  const { sent, publishHeld, open } = await zoneFixture(page);
  await open();
  await startShortcut(page);
  await expect.poll(() => sent.length).toBe(1);
  await publishHeld(true, 'someone-elses-hold');
  await page.waitForTimeout(1500);
  expect(sent.map(command => command.kind)).toEqual(['coordinatedShortcut']);
});

test('without a computer that can release the zone, a start asks before going on without it', async ({ page }) => {
  const { detail, floor, sent, open } = await zoneFixture(page, { supported: false });
  const dialog = await open();
  const toggle = dialog.getByRole('button', { name: 'Temporary exclusion zone', exact: true });
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByText('Update Platform and Dreame on that computer', { exact: false })).toBeVisible();
  await startShortcut(page, 'Start without the zone');
  await expect.poll(() => sent).toEqual(plainStart(detail, floor));
});

// While the pads dry the robot is not free, so no computer offers to add a zone.
const dryingRobot: Partial<Snapshot> = {
  phase: 'stationBusy',
  stationStatus: 'stationDrying',
  station: ['stopDry'],
  workActive: true,
  canCancel: true,
  cleaningJob: false,
  mapHoldReady: false,
  mapHoldRelease: false,
  shortcutProtocol: 0,
  coordinatedPlansAvailable: true,
  coordinatedPlansReady: false,
};
const freeRobot: Partial<Snapshot> = {
  phase: 'docked',
  stationStatus: 'stationIdle',
  station: [],
  workActive: false,
  canCancel: false,
  mapHoldReady: true,
  mapHoldRelease: true,
  shortcutProtocol: 2,
  coordinatedPlansReady: true,
};

async function askWhileDrying(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Cleaning shortcuts' }).click();
  await page.locator('.shortcut-run').filter({ hasText: 'Kitchen' }).click();
  return approval(page);
}

test('a shortcut approved while the pads dry stops the drying, adds the zone and then starts', async ({ page }) => {
  const { detail, floor, sent, ids, publish, publishHeld } = await zoneFixture(page, { snapshot: dryingRobot });
  const dialog = await askWhileDrying(page);
  await expect(dialog).toContainText('Starting stops the drying first');
  await expect(dialog).not.toContainText('Update Platform');
  await expect(dialog).not.toContainText('without the zone');
  await expect(dialog.locator('.native-zone-preview')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'Stop drying and start', exact: true }).click();
  await expect.poll(() => sent).toEqual([{ kind: 'stopDry' }]);
  // The robot is free, but no computer has yet offered to add the zone: the shortcut waits for it.
  await publish({ ...freeRobot, mapHoldReady: false, mapHoldRelease: false, shortcutProtocol: 0 });
  await page.waitForTimeout(900);
  expect(sent).toHaveLength(1);
  await publish(freeRobot);
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toMatchObject({
    kind: 'coordinatedShortcut',
    mapOnly: true,
    releaseAfterCleaning: true,
    native: { shortcutId: 32, stages: 1 },
  });
  await publishHeld(true, ids[1], { forShortcut: true }, freeRobot);
  await expect.poll(() => sent.length, { timeout: 15_000 }).toBe(3);
  expect(sent[2]).toEqual({
    kind: 'startNativeShortcut',
    shortcutId: 32,
    mapId: floor.id,
    mapRevision: 'native-map-held',
    revision: detail.revision,
    holdRun: ids[1],
    stages: 1,
  });
});

test('a shortcut without a zone also stops the drying before it starts', async ({ page }) => {
  const { detail, floor, sent, publish } = await zoneFixture(page, {
    snapshot: dryingRobot,
    remembered: { enabled: false },
  });
  await (await askWhileDrying(page)).getByRole('button', { name: 'Stop drying and start', exact: true }).click();
  await expect.poll(() => sent).toEqual([{ kind: 'stopDry' }]);
  await publish(freeRobot);
  await expect.poll(() => sent, { timeout: 15_000 }).toEqual([{ kind: 'stopDry' }, ...plainStart(detail, floor)]);
});

test('drying that does not stop starts nothing', async ({ page }) => {
  const { sent } = await zoneFixture(page, { snapshot: dryingRobot });
  await page.route('**/api/v1/commands', route => {
    sent.push(route.request().postDataJSON().command);
    return route.fulfill({ status: 409, headers: { 'X-HomeHub-Dispatch': 'none' }, json: { reason: 'admissionBusy' } });
  });
  await (await askWhileDrying(page)).getByRole('button', { name: 'Stop drying and start', exact: true }).click();
  await expect(
    page.getByText('The drying was not confirmed as stopped, so the shortcut was not started.', { exact: false }),
  ).toBeVisible();
  expect(sent).toEqual([{ kind: 'stopDry' }]);
});

test('other work of the robot is named as the reason, not a missing update', async ({ page }) => {
  const { sent } = await zoneFixture(page, {
    snapshot: { ...dryingRobot, stationStatus: 'stationWashing', station: ['stopWash'], canCancel: false },
  });
  const dialog = await askWhileDrying(page);
  await expect(dialog).toContainText('The robot is doing something else.');
  await expect(dialog).not.toContainText('Update Platform');
  await expect(dialog.getByRole('button', { name: 'Start', exact: true })).toBeDisabled();
  expect(sent).toEqual([]);
});

test('adding the temporary area while the pads dry asks first and then stops the drying', async ({ page }) => {
  const { floor, sent, publish, zone } = await zoneFixture(page, { snapshot: dryingRobot });
  await page.route('**/api/v1/devices/test-robot/maps/7/exclusion-run', route =>
    route.fulfill({ json: { phase: 'idle', restriction: 'inactive' } }),
  );
  await page.goto('/');
  const add = page.getByRole('button', { name: 'Add temporary no-go', exact: true });
  await expect(add).toBeEnabled();
  await add.click();
  const question = page.getByRole('dialog', { name: 'Stop drying the mop pads?' });
  await question.getByRole('button', { name: 'Keep drying' }).click();
  await expect(question).toHaveCount(0);
  expect(sent).toEqual([]);
  await add.click();
  await question.getByRole('button', { name: 'Stop drying and add the area', exact: true }).click();
  await expect.poll(() => sent).toEqual([{ kind: 'stopDry' }]);
  await publish(freeRobot);
  await expect
    .poll(() => sent)
    .toEqual([
      { kind: 'stopDry' },
      {
        kind: 'coordinatedShortcut',
        floor: floor.id,
        revision: floor.revision,
        shortcut: zone,
        overrides: {},
        mapOnly: true,
      },
    ]);
});

test('separate passes chosen while the pads dry start after the drying was stopped', async ({ page }) => {
  const passes: Partial<Snapshot> = {
    mode: 'sweepThenMop',
    modes: ['sweep', 'mop', 'sweepThenMop'],
    deviceSettings: { customizedCleaning: false },
  };
  const { sent, publish } = await zoneFixture(page, { snapshot: { ...dryingRobot, ...passes } });
  await page.goto('/');
  await page.getByRole('button', { name: 'Separate vacuum and mop passes', exact: true }).click();
  await page.locator('.action-group .primary-button').click();
  await page
    .getByRole('dialog', { name: 'Stop drying the mop pads?' })
    .getByRole('button', { name: 'Stop drying and start cleaning', exact: true })
    .click();
  await expect.poll(() => sent).toEqual([{ kind: 'stopDry' }]);
  await publish({ ...freeRobot, ...passes });
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toMatchObject({
    kind: 'coordinatedClean',
    floor: '7',
    plan: { mode: 'sweepThenMop', target: { scope: 'all' } },
  });
});

test('declining the question about going on without the zone sends nothing', async ({ page }) => {
  const { sent, open } = await zoneFixture(page, { supported: false });
  const dialog = await open();
  await dialog.getByRole('button', { name: 'Start shortcut', exact: true }).click();
  await approval(page).getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(approval(page)).toHaveCount(0);
  await page.waitForTimeout(600);
  expect(sent).toEqual([]);
});

test('turning the zone off starts without the question even when no computer could apply it', async ({ page }) => {
  const { detail, floor, sent, open } = await zoneFixture(page, { supported: false, remembered: { enabled: false } });
  await open();
  await startShortcut(page);
  await expect.poll(() => sent).toEqual(plainStart(detail, floor));
});

test('when the private shortcuts cannot be read the zone is not guessed at', async ({ page }) => {
  const { detail, floor, sent, open } = await zoneFixture(page, { plans: 'error' });
  const dialog = await open();
  await expect(dialog.getByText('could not be read', { exact: false })).toBeVisible();
  await startShortcut(page, 'Start without the zone');
  await expect.poll(() => sent).toEqual(plainStart(detail, floor));
});

test('a remembered zone that no longer exists is not replaced by another one', async ({ page }) => {
  const { sent, open } = await zoneFixture(page, { remembered: { enabled: true, plan: 'deleted-zone' } });
  const dialog = await open();
  await expect(dialog.getByText('no longer exists', { exact: false })).toBeVisible();
  await expect(dialog.getByRole('combobox')).toHaveValue('');
  await dialog.getByRole('button', { name: 'Start shortcut', exact: true }).click();
  await expect(approval(page).getByRole('button', { name: 'Start without the zone' })).toBeVisible();
  await approval(page).getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.waitForTimeout(600);
  expect(sent).toEqual([]);
});

test('with no private shortcut zone for the map, the shortcut starts as it is and says so', async ({ page }) => {
  const { detail, floor, sent, open } = await zoneFixture(page, { plans: 'none' });
  const dialog = await open();
  await expect(dialog.getByText('Save a temporary no-go area', { exact: false })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Temporary exclusion zone', exact: true })).toHaveCount(0);
  await startShortcut(page);
  await expect.poll(() => sent).toEqual(plainStart(detail, floor));
});

test('a zone that a permanent no-go already covers changes nothing on the map', async ({ page }) => {
  const { detail, floor, sent, open } = await zoneFixture(page, { noGo: [[0, 0, 1000, 1000]] });
  const dialog = await open();
  await expect(dialog.getByText('already a no-go zone on the map', { exact: false })).toBeVisible();
  await startShortcut(page);
  await expect
    .poll(() => sent)
    .toEqual([
      {
        kind: 'startNativeShortcut',
        shortcutId: 32,
        mapId: floor.id,
        mapRevision: floor.revision,
        revision: detail.revision,
      },
    ]);
});

// The zone the person added by hand: on the map, and not made for any shortcut.
const heldByPerson = {
  snapshot: {
    sharedRun: {
      id: 'my-zone',
      state: 'review',
      stage: 0,
      total: 1,
      controlPaused: false,
      mapHold: 'held',
      nativeHoldControl: true,
      mapHeld: true,
    },
  } satisfies Partial<Snapshot>,
  noGo: [[110, 80, 450, 420]] as [number, number, number, number][],
};

test('a temporary zone that is already on the map lets the shortcut start at once and stays afterwards', async ({
  page,
}) => {
  const { detail, floor, sent } = await zoneFixture(page, heldByPerson);
  await page.goto('/');
  await page.getByRole('button', { name: 'Cleaning shortcuts' }).click();
  await page.getByRole('button', { name: 'Kitchen', exact: true }).click();
  await expect(approval(page)).toContainText('The temporary zone is already on the map.');
  await expect(approval(page).locator('.native-zone-preview')).toHaveCount(1);
  await expect(approval(page).getByRole('button', { name: 'Remove temporary no-go' })).toHaveCount(0);
  await approval(page).getByRole('button', { name: 'Start', exact: true }).click();
  await expect
    .poll(() => sent)
    .toEqual([
      {
        kind: 'startNativeShortcut',
        shortcutId: 32,
        mapId: floor.id,
        mapRevision: floor.revision,
        revision: detail.revision,
        holdRun: 'my-zone',
        stages: 1,
      },
    ]);
  await page.waitForTimeout(800);
  expect(sent).toHaveLength(1);
});

test('a refused start under a zone the person added does not touch that zone', async ({ page }) => {
  const { sent } = await zoneFixture(page, { ...heldByPerson, rejectStart: true });
  await page.goto('/');
  await page.getByRole('button', { name: 'Cleaning shortcuts' }).click();
  await page.getByRole('button', { name: 'Kitchen', exact: true }).click();
  await approval(page).getByRole('button', { name: 'Start', exact: true }).click();
  await expect(
    page.getByText('The shortcut was not sent. The temporary zone stays on the map.', { exact: false }),
  ).toBeVisible();
  expect(sent.map(command => command.kind)).toEqual(['startNativeShortcut']);
});

test('the approval switches the zone, and a zone on the map is removed before a start without it', async ({ page }) => {
  const { detail, floor, sent, publishFree } = await zoneFixture(page, heldByPerson);
  await page.goto('/');
  await page.getByRole('button', { name: 'Cleaning shortcuts' }).click();
  await page.getByRole('button', { name: 'Kitchen', exact: true }).click();
  const dialog = approval(page);
  const toggle = dialog.getByRole('button', { name: 'Temporary exclusion zone', exact: true });
  const start = dialog.getByRole('button', { name: 'Start', exact: true });
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(start).toBeEnabled();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(dialog).toContainText('To clean without it, remove it first.');
  await expect(start).toBeDisabled();
  await dialog.getByRole('button', { name: 'Remove temporary no-go' }).click();
  await expect.poll(() => sent).toEqual([{ kind: 'removeMapHold', run: 'my-zone' }]);
  await publishFree();
  await expect(dialog).toContainText('The shortcut starts on the map as it is.');
  await start.click();
  await expect.poll(() => sent.slice(1)).toEqual(plainStart(detail, floor));
});

test('the approval turns the zone on and off for this start', async ({ page }) => {
  const { detail, floor, sent } = await zoneFixture(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Cleaning shortcuts' }).click();
  await page.getByRole('button', { name: 'Kitchen', exact: true }).click();
  const dialog = approval(page);
  const toggle = dialog.getByRole('button', { name: 'Temporary exclusion zone', exact: true });
  await expect(dialog.locator('.native-zone-preview')).toHaveCount(1);
  await toggle.click();
  await expect(dialog).toContainText('The shortcut starts on the map as it is.');
  await expect(dialog.locator('.native-zone-preview')).toHaveCount(0);
  await toggle.click();
  await expect(dialog.locator('.native-zone-preview')).toHaveCount(1);
  await toggle.click();
  await dialog.getByRole('button', { name: 'Start', exact: true }).click();
  await expect.poll(() => sent).toEqual(plainStart(detail, floor));
});

test('a zone left by an earlier shortcut is not taken for one the person added', async ({ page }) => {
  const { sent, publishHeld } = await zoneFixture(page, { noGo: heldByPerson.noGo });
  await page.goto('/');
  await page.getByRole('button', { name: 'Cleaning shortcuts' }).click();
  await page.getByRole('button', { name: 'Kitchen', exact: true }).click();
  await publishHeld(true, 'earlier-shortcut');
  await expect(approval(page)).toContainText('The zone added for a shortcut is still on the map.');
  await expect(approval(page).getByRole('button', { name: 'Start', exact: true })).toBeDisabled();
  await expect(approval(page).getByRole('button', { name: 'Remove temporary no-go' })).toBeEnabled();
  expect(sent).toEqual([]);
});

test('the shortcut list starts a shortcut after approval, with its own zone switch', async ({ page }) => {
  const { detail, floor, sent } = await zoneFixture(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Cleaning shortcuts' }).click();
  const zoneSwitch = page.getByRole('button', { name: 'Temporary exclusion zone: Kitchen' });
  await expect(zoneSwitch).toHaveAttribute('aria-pressed', 'true');
  await zoneSwitch.click();
  await expect(zoneSwitch).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'Kitchen', exact: true }).click();
  await expect(approval(page)).toContainText('The shortcut starts on the map as it is.');
  await expect(approval(page).locator('.shortcut-confirm-stage .shortcut-map-preview')).toHaveCount(1);
  await expect(approval(page).locator('.native-zone-preview')).toHaveCount(0);
  expect(sent).toEqual([]);
  await approval(page).getByRole('button', { name: 'Start', exact: true }).click();
  await expect.poll(() => sent).toEqual(plainStart(detail, floor));
});

test('no card of the control column is squashed when the column is taller than the screen', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 650 });
  // The choices a real robot reports, which fill the column beyond the screen.
  await zoneFixture(page, {
    snapshot: {
      mode: 'both',
      modes: ['sweep', 'mop', 'both', 'sweepThenMop'],
      suction: 'standard',
      suctionLevels: ['quiet', 'standard', 'strong', 'turbo'],
      water: 'medium',
      waterLevels: ['low', 'medium', 'high'],
      wetness: 16,
      route: 'standard',
      routes: ['quick', 'standard', 'intensive', 'slow'],
    },
  });
  await page.goto('/');
  const column = page.locator('.control-body');
  const squashed = () =>
    column.evaluate(element =>
      [...element.children]
        .filter(child => child.getBoundingClientRect().height + 1 < child.scrollHeight)
        .map(child => child.className),
    );
  const toggle = page.getByRole('button', { name: 'Cleaning shortcuts' });
  await expect(toggle).toBeAttached();
  await expect.poll(() => column.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  await expect.poll(squashed).toEqual([]);
  await toggle.click();
  await expect(page.getByRole('button', { name: 'Edit shortcuts' })).toBeVisible();
  await expect.poll(squashed).toEqual([]);
});

test('a nickname is kept by HomeHub and shown instead of the robot name', async ({ page }) => {
  await zoneFixture(page);
  let aliases: { id: number; name: string; alias: string }[] = [];
  const writes: unknown[] = [];
  await page.route('**/api/v1/devices/test-robot/shortcut-aliases*', route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      writes.push(body);
      aliases = body.alias === null ? [] : [body];
    }
    return route.fulfill({ json: aliases });
  });
  await page.goto('/');
  const dialog = await openShortcutEditor(page);
  await dialog.getByRole('button', { name: 'Kitchen', exact: true }).click();
  await dialog.getByRole('button', { name: 'Add nickname' }).click();
  await dialog.getByRole('textbox', { name: 'Nickname' }).fill('Dinner table');
  await dialog.getByRole('button', { name: 'Save nickname' }).click();
  await expect(dialog.getByRole('heading', { name: 'Dinner table' })).toBeVisible();
  expect(writes).toEqual([{ id: 32, name: 'Kitchen', alias: 'Dinner table', marks: [], expected: { value: null } }]);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('button', { name: 'Dinner table', exact: true })).toBeVisible();
});

test('icons with a number of passes can mark a shortcut, with or without a nickname', async ({ page }) => {
  await zoneFixture(page);
  let aliases: { id: number; name: string; alias: string; marks?: unknown[] }[] = [];
  const writes: unknown[] = [];
  await page.route('**/api/v1/devices/test-robot/shortcut-aliases*', route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      writes.push(body);
      aliases = body.alias === null && !body.marks.length ? [] : [{ ...body, alias: body.alias ?? '' }];
    }
    return route.fulfill({ json: aliases });
  });
  await page.goto('/');
  const dialog = await openShortcutEditor(page);
  await dialog.getByRole('button', { name: 'Kitchen', exact: true }).click();
  await dialog.getByRole('button', { name: 'Add nickname' }).click();
  await expect(dialog.getByRole('button', { name: 'Save nickname' })).toBeDisabled();
  // Pressing another count moves the icon; pressing the same one removes it.
  await dialog.getByRole('button', { name: 'Mop ×1', exact: true }).click();
  await dialog.getByRole('button', { name: 'Mop ×2', exact: true }).click();
  await dialog.getByRole('button', { name: 'Vacuum ×1', exact: true }).click();
  await dialog.getByRole('button', { name: 'Vacuum & mop ×3', exact: true }).click();
  await dialog.getByRole('button', { name: 'Vacuum & mop ×3', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save nickname' }).click();
  await expect
    .poll(() => writes)
    .toEqual([
      {
        id: 32,
        name: 'Kitchen',
        alias: null,
        marks: [
          { mode: 'sweep', passes: 1 },
          { mode: 'mop', passes: 2 },
        ],
        expected: { value: null },
      },
    ]);
  await dialog.getByRole('button', { name: 'Close' }).click();
  const row = page.locator('.shortcut-run');
  await expect(row).toContainText('Kitchen');
  await expect(row.getByRole('img', { name: 'Vacuum ×1' })).toBeVisible();
  await expect(row.getByRole('img', { name: 'Mop ×2' })).toBeVisible();
  await row.click();
  await expect(approval(page).getByRole('img', { name: 'Mop ×2' })).toBeVisible();
});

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

// A refused save is called a rejection only when the answer proves nothing was sent.
async function refusedShortcutSave(page: Page, headers: Record<string, string>) {
  const floor = { id: '7', name: 'Main floor', revision: 'native-map' };
  await mockBridge(page, { activeMap: floor.id, maps: [floor] });
  await page.route('**/api/v1/maps/7?*', route =>
    route.fulfill({ json: { ...demoMaps.main, id: floor.id, revision: floor.revision, deviceId: device.id } }),
  );
  await page.route('**/api/v1/devices/test-robot/native-shortcuts', route =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 409, headers, json: { reason: 'conflict' } })
      : route.fulfill({
          json: {
            status: 'online',
            shortcuts: [],
            startBlocked: false,
            writeSupported: true,
            trialEnabled: false,
            writePending: false,
            catalogueRevision: 'b'.repeat(64),
          },
        }),
  );
  await page.goto('/');
  const dialog = await openShortcutEditor(page);
  await dialog.getByRole('button', { name: 'Create shortcut' }).click();
  await dialog.getByLabel('Shortcut name').fill('Kitchen plan');
  await dialog.locator('.native-editor-stage').nth(0).getByRole('button', { name: 'Kitchen', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save to robot' }).click();
  return dialog;
}

test('a refused shortcut save that proves nothing was sent is a rejection', async ({ page }) => {
  const dialog = await refusedShortcutSave(page, { 'X-HomeHub-Dispatch': 'none' });
  await expect(dialog.getByText('The robot could not accept the save', { exact: false })).toBeVisible();
});

test('a refused shortcut save without that proof is not claimed as a rejection', async ({ page }) => {
  const dialog = await refusedShortcutSave(page, {});
  await expect(dialog.getByText('Save was not confirmed', { exact: false })).toBeVisible();
  await expect(dialog.getByText('The robot could not accept the save', { exact: false })).toHaveCount(0);
});

test('native shortcut studio creates and edits ordered room stages only after explicit save', async ({ page }) => {
  const floor = { id: '7', name: 'Main floor', revision: 'native-map' };
  await mockBridge(page, { activeMap: floor.id, maps: [floor] });
  await page.route('**/api/v1/maps/7?*', route =>
    route.fulfill({ json: { ...demoMaps.main, id: floor.id, revision: floor.revision, deviceId: device.id } }),
  );
  let detail: NativeShortcutDetail | undefined;
  const writes: NativeShortcutEdit[] = [];
  await page.route('**/api/v1/devices/test-robot/native-shortcuts', async route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as Extract<NativeShortcutEdit, { operation: 'create' | 'content' }>;
      writes.push(body);
      detail = {
        shortcut: {
          id: 32,
          name: body.operation === 'create' ? body.name : (detail?.shortcut.name ?? ''),
          activity: 'idle',
        },
        mapId: '7',
        revision: (writes.length === 1 ? 'c' : 'd').repeat(64),
        trialStart: false,
        tasks: body.stages.map(stage => stage.rooms),
      };
      return route.fulfill({ json: { status: 'verified', id: 32 } });
    }
    return route.fulfill({
      json: {
        status: 'online',
        shortcuts: detail ? [detail.shortcut] : [],
        startBlocked: false,
        writeSupported: true,
        trialEnabled: false,
        writePending: false,
        catalogueRevision: 'b'.repeat(64),
      },
    });
  });
  await page.route('**/api/v1/devices/test-robot/native-shortcuts/32', route => route.fulfill({ json: detail }));
  await page.goto('/');
  const dialog = await openShortcutEditor(page);
  await dialog.getByRole('button', { name: 'Create shortcut' }).click();
  await dialog.getByLabel('Shortcut name').fill('Kitchen plan');
  const first = dialog.locator('.native-editor-stage').nth(0);
  await first.getByRole('button', { name: 'Select all', exact: true }).click();
  await expect(first.locator('.native-room-picks [aria-pressed="true"]')).toHaveCount(demoMaps.main.rooms.length);
  await first.getByRole('button', { name: 'Clear selection', exact: true }).click();
  await expect(first.locator('.native-room-picks [aria-pressed="true"]')).toHaveCount(0);
  await first.getByRole('button', { name: 'Kitchen', exact: true }).click();
  await expect(first.getByLabel('Cleaning mode', { exact: true })).toHaveCount(1);
  await first.getByRole('button', { name: 'Living room', exact: true }).click();
  // Collapsed room fields are still in the DOM. Each field must have exactly
  // one name, and bulk settings must not share the per-room accessible name.
  for (const field of ['Cleaning mode', 'Passes', 'Suction power']) {
    await expect(first.getByLabel(field, { exact: true })).toHaveCount(1);
    for (const room of ['Kitchen', 'Living room']) {
      await expect(first.getByLabel(`${field} · ${room}`, { exact: true })).toHaveCount(1);
    }
  }
  await first.getByRole('combobox', { name: 'Suction power', exact: true }).selectOption('strong');
  await first.getByRole('button', { name: 'Duplicate stage 1' }).click();
  const second = dialog.locator('.native-editor-stage').nth(1);
  await expect(second.getByRole('button', { name: 'Kitchen', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await second.getByLabel('Cleaning mode', { exact: true }).selectOption('mop');
  await second.getByLabel('Passes', { exact: true }).selectOption('2');
  await second.getByLabel('Mop route', { exact: true }).selectOption('slow');
  await second.getByText('Individual room settings & order', { exact: false }).click();
  for (const field of ['Cleaning mode', 'Passes', 'Mop wetness', 'Mop route']) {
    await expect(second.getByLabel(field, { exact: true })).toHaveCount(1);
    for (const room of ['Kitchen', 'Living room']) {
      await expect(second.getByRole('combobox', { name: `${field} · ${room}`, exact: true })).toHaveCount(1);
    }
  }
  await second.getByRole('combobox', { name: 'Passes · Living room', exact: true }).selectOption('3');
  await expect(second.getByLabel('Passes', { exact: true })).toHaveValue('');
  expect(writes).toEqual([]);
  await dialog.getByRole('button', { name: 'Save to robot' }).click();
  await expect(dialog.getByRole('heading', { name: 'Kitchen plan' })).toBeVisible();
  expect(writes).toEqual([
    {
      operation: 'create',
      name: 'Kitchen plan',
      catalogueRevision: 'b'.repeat(64),
      mapId: '7',
      mapRevision: 'native-map',
      stages: [
        {
          rooms: [
            { roomId: 2, mode: 'sweep', suction: 'strong', passes: 1, wetness: null, route: null },
            { roomId: 1, mode: 'sweep', suction: 'strong', passes: 1, wetness: null, route: null },
          ],
        },
        {
          rooms: [
            { roomId: 2, mode: 'mop', suction: 'strong', passes: 2, wetness: 16, route: 'slow' },
            { roomId: 1, mode: 'mop', suction: 'strong', passes: 3, wetness: 16, route: 'slow' },
          ],
        },
      ],
    },
  ]);
  await dialog.getByRole('button', { name: 'Edit stages' }).click();
  await expect(dialog.getByRole('button', { name: 'Save to robot' })).toBeDisabled();
  await dialog.locator('.native-editor-stage').nth(1).getByRole('button', { name: 'Move up Stage 2' }).click();
  await dialog.getByRole('button', { name: 'Save to robot' }).click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[1]).toMatchObject({
    operation: 'content',
    id: 32,
    revision: 'c'.repeat(64),
    stages: [{ source: 1 }, { source: 0 }],
  });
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
  await expect(page.getByText('Last reported cleaning path. The robot has not sent a newer path.')).toBeVisible();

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
  await acknowledge.click();
  await expect(page.getByText(message, { exact: true })).toHaveCount(0);
  await second.reload();
  await expect(second.getByRole('region', { name: 'Temporary no-go area' })).toBeVisible();
  await expect(second.getByText(message, { exact: true })).toHaveCount(0);
  expect(commandWrites).toBe(0);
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
  await page.route('**/api/v1/devices/test-robot/maps/main/exclusion-run', route => {
    expect(route.request().method()).toBe('GET');
    return route.fulfill({ json: { phase: 'idle', restriction: 'inactive', levelOverrides: true } });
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
  await expect(page.getByText('You can clean around it', { exact: false })).toBeVisible();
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
  page.once('dialog', dialog => void dialog.accept());
  await page.getByRole('button', { name: 'Verify Stop and restore map' }).click();
  await expect.poll(() => recoveryTargets).toEqual(['shared-hold']);
  expect(sent[4]).toEqual({ kind: 'stop' });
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
  const surface = (await dialog.locator('.map-canvas').boundingBox())!;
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

test('the sign-in dialog explains why the saved Dreame account could not be restored', async ({ page }) => {
  await mockBridge(page, { connection: 'reauthRequired', device: undefined, vaultIssue: 'undecryptable' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Sign in again', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText(
    'The current Windows account could not decrypt the saved sign-in data. Sign in again.',
  );
});

test('manual drive starts on a held key only and terminates when the document loses focus', async ({ page }) => {
  await mockBridge(page, { phase: 'idle' });
  const commands: string[] = [];
  await page.route('**/api/v1/drive', route => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { available: true, stopUncertain: commands.includes('stop') } });
    }
    const command = route.request().postDataJSON();
    commands.push(command.action);
    if (command.action === 'hold') {
      expect(command.direction).toBe('left');
      expect(command.sequence).toBeGreaterThan(0);
    }
    return route.fulfill({
      json:
        command.action === 'arm'
          ? { lease: 'fixture' }
          : command.action === 'stop'
            ? { state: 'uncertain' }
            : { accepted: true },
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Manual drive' }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  expect(commands).toEqual([]);
  await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
  await page.keyboard.down('ArrowLeft');
  await expect.poll(() => commands.includes('hold')).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await page.keyboard.up('ArrowLeft');
  await expect(dialog.getByRole('alert')).toHaveText(
    'Stop could not be verified. Check the robot. Driving and other motion commands are blocked while the stop is uncertain.',
  );
  expect(commands.filter(action => action === 'stop')).toHaveLength(1);
  expect(commands.at(-1)).toBe('stop');
  await page.reload();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Manual drive' }).click();
  await expect(dialog.getByRole('button', { name: 'Turn left' })).toBeDisabled();
  expect(commands.filter(action => action === 'arm')).toHaveLength(1);
});

test('manual drive owns initial focus on every opening, without issuing a motion command', async ({ page }) => {
  await mockBridge(page, { phase: 'idle' });
  const actions: string[] = [];
  await page.route('**/api/v1/drive', route => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { available: true, reverseAvailable: true, stopUncertain: false } });
    }
    actions.push(route.request().postDataJSON().action);
    return route.fulfill({ json: { accepted: true } });
  });
  await page.goto('/');
  const launcher = page.getByRole('button', { name: 'Manual drive', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  const pad = dialog.getByRole('group', { name: 'Manual drive' });
  for (const section of ['dashboard', 'settings']) {
    if (section === 'settings') await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await launcher.click();
    await expect(pad).toBeFocused();
    await expect(dialog.locator('.drive-status')).toHaveText('Ready');
    // A user may deliberately leave the pad; an arrow outside it must not drive.
    const close = dialog.getByRole('button', { name: 'Close', exact: true });
    await close.focus();
    await page.keyboard.press('ArrowUp');
    await expect(close).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(launcher).toBeFocused();
    expect(actions).toEqual([]);
  }
});

test('qualified reverse uses the down arrow and the pointer, then sends stop on release', async ({ page }) => {
  await mockBridge(page, { phase: 'idle' });
  const actions: string[] = [];
  await page.route('**/api/v1/drive', route => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { available: true, reverseAvailable: true, stopUncertain: false } });
    }
    const command = route.request().postDataJSON();
    actions.push(command.action);
    if (command.action === 'hold') expect(command.direction).toBe('reverse');
    return route.fulfill({
      json:
        command.action === 'arm'
          ? { lease: 'fixture' }
          : command.action === 'stop'
            ? { state: 'stopAcknowledged' }
            : { accepted: true },
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Manual drive' }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
  await page.keyboard.down('ArrowDown');
  await expect(dialog.locator('.drive-status')).toHaveText('Sending direction…');
  await page.keyboard.up('ArrowDown');
  await expect(dialog.locator('.drive-status')).toHaveText('The stop command was acknowledged.');
  expect(actions.filter(action => action !== 'hold')).toEqual(['arm', 'stop']);

  await dialog.getByRole('button', { name: 'Reverse' }).hover();
  await page.mouse.down();
  await expect(dialog.locator('.drive-status')).toHaveText('Sending direction…');
  await page.mouse.up();
  await expect(dialog.locator('.drive-status')).toHaveText('The stop command was acknowledged.');
  expect(actions.filter(action => action !== 'hold')).toEqual(['arm', 'stop', 'arm', 'stop']);
});

test('reverse is disabled by default and never sends a turn-around command', async ({ page }) => {
  await mockBridge(page, { phase: 'idle' });
  const actions: string[] = [];
  await page.route('**/api/v1/drive', route => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { available: true, reverseAvailable: false, stopUncertain: false } });
    actions.push(route.request().postDataJSON().action);
    return route.fulfill({ json: { accepted: true } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
  await expect(dialog.getByRole('button', { name: 'Reverse' })).toBeDisabled();
  await page.keyboard.down('ArrowDown');
  await page.keyboard.up('ArrowDown');
  expect(actions).toEqual([]);
  await expect(dialog.getByText('Reverse is not yet verified on this model and is disabled.')).toBeVisible();
});

test('direction switches on one lease even while the previous heartbeat is in flight', async ({ page }) => {
  await mockBridge(page, { phase: 'idle' });
  const actions: string[] = [];
  let unblock!: () => void;
  const first = new Promise<void>(resolve => {
    unblock = resolve;
  });
  let lastSequence = 0;
  await page.route('**/api/v1/drive', async route => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { available: true, reverseAvailable: true, stopUncertain: false } });
    const command = route.request().postDataJSON();
    if (command.action === 'hold') {
      expect(command.lease).toBe('fixture');
      expect(command.sequence).toBe(++lastSequence);
      actions.push(`hold:${command.direction}`);
      if (lastSequence === 1) await first;
    } else actions.push(command.action);
    return route.fulfill({
      json:
        command.action === 'arm'
          ? { lease: 'fixture' }
          : command.action === 'stop'
            ? { state: 'stopAcknowledged' }
            : { accepted: true },
    });
  });
  try {
    await page.goto('/');
    await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Manual drive' });
    await page.keyboard.down('ArrowUp');
    await expect.poll(() => actions).toEqual(['arm', 'hold:forward']);
    await page.keyboard.down('ArrowLeft');
    await page.keyboard.down('ArrowRight');
    await page.keyboard.up('ArrowUp');
    await page.keyboard.up('ArrowLeft');
    expect(actions).toEqual(['arm', 'hold:forward']);
    unblock();
    await expect.poll(() => actions.includes('hold:right')).toBe(true);
    expect(actions).not.toContain('hold:left');
    expect(actions.filter(action => action === 'arm')).toHaveLength(1);
    expect(actions).not.toContain('stop');
    await expect(dialog.getByRole('button', { name: 'Turn right' })).toHaveAttribute('data-held', 'true');
    await page.keyboard.down('ArrowDown');
    await page.keyboard.up('ArrowRight');
    await expect.poll(() => actions.includes('hold:reverse')).toBe(true);
    await page.keyboard.up('ArrowDown');
    await expect(dialog.locator('.drive-status')).toHaveText('The stop command was acknowledged.');
    expect(actions.filter(action => action === 'stop')).toHaveLength(1);
    expect(actions.at(-1)).toBe('stop');
  } finally {
    unblock();
  }
});

for (const stopState of ['stopAcknowledged', 'uncertain']) {
  test(`a held next direction waits for the previous stop (${stopState})`, async ({ page }) => {
    await mockBridge(page, { phase: 'idle' });
    let arms = 0;
    let stopRequested = false;
    let stopReplied = false;
    let rightHeld = false;
    let reply!: () => void;
    const stopping = new Promise<void>(resolve => {
      reply = resolve;
    });
    await page.route('**/api/v1/drive', async route => {
      if (route.request().method() === 'GET') {
        return route.fulfill({ json: { available: true, stopUncertain: false } });
      }
      const command = route.request().postDataJSON();
      if (command.action === 'arm') {
        if (++arms > 1) expect(stopReplied).toBe(true);
        return route.fulfill({ json: { lease: `fixture-${arms}` } });
      }
      if (command.action === 'stop') {
        stopRequested = true;
        await stopping;
        stopReplied = true;
        return route.fulfill({ json: { state: stopState } });
      }
      if (command.direction === 'right') rightHeld = true;
      return route.fulfill({ json: { accepted: true } });
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Manual drive' }).click();
    const dialog = page.getByRole('dialog', { name: 'Manual drive' });
    await page.keyboard.down('ArrowLeft');
    await expect(dialog.locator('.drive-status')).toHaveText('Sending direction…');
    await page.keyboard.up('ArrowLeft');
    await expect.poll(() => stopRequested).toBe(true);
    await page.keyboard.down('ArrowRight');
    expect(arms).toBe(1);
    reply();
    if (stopState === 'stopAcknowledged') {
      await expect.poll(() => rightHeld).toBe(true);
      expect(arms).toBe(2);
    } else {
      await expect(dialog.getByRole('alert')).toHaveText(/Stop could not be verified/);
      expect(arms).toBe(1);
      expect(rightHeld).toBe(false);
    }
    await page.keyboard.up('ArrowRight');
  });
}

test('releasing during arm serializes cleanup before a new direction, even across navigation', async ({ page }) => {
  await mockBridge(page, { phase: 'idle' });
  const actions: string[] = [];
  let armReply!: () => void;
  let stopReply!: () => void;
  const firstArm = new Promise<void>(resolve => {
    armReply = resolve;
  });
  const firstStop = new Promise<void>(resolve => {
    stopReply = resolve;
  });
  let arms = 0;
  await page.route('**/api/v1/drive', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { available: true, stopUncertain: false } });
    const command = route.request().postDataJSON();
    actions.push(command.action === 'hold' ? `hold:${command.direction}` : command.action);
    if (command.action === 'arm') {
      const arm = ++arms;
      if (arm === 1) await firstArm;
      return route.fulfill({ json: { lease: `lease-${arm}` } });
    }
    if (command.action === 'stop') {
      if (command.lease === 'lease-1') await firstStop;
      return route.fulfill({ json: { state: 'stopAcknowledged' } });
    }
    return route.fulfill({ json: { accepted: true } });
  });
  try {
    await page.goto('/');
    await page.getByRole('button', { name: 'Manual drive' }).click();
    const dialog = page.getByRole('dialog', { name: 'Manual drive' });
    await page.keyboard.down('ArrowUp');
    await expect.poll(() => actions).toEqual(['arm']);
    await page.keyboard.up('ArrowUp');
    await expect(dialog.locator('.drive-status')).toHaveText('Waiting for stop acknowledgement…');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Manual drive' }).click();
    await page.keyboard.down('ArrowRight');
    expect(actions).toEqual(['arm']);
    armReply();
    await expect.poll(() => actions).toEqual(['arm', 'stop']);
    stopReply();
    await expect.poll(() => actions.includes('hold:right')).toBe(true);
    expect(actions.slice(0, 4)).toEqual(['arm', 'stop', 'arm', 'hold:right']);
    expect(actions).not.toContain('hold:forward');
    await page.keyboard.up('ArrowRight');
    await expect(dialog.locator('.drive-status')).toHaveText('The stop command was acknowledged.');
  } finally {
    armReply();
    stopReply();
  }
});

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
    test(`native point navigation from ${phase} (${singleFloor ? 'single saved floor without live pose' : 'active floor'}) waits for explicit send and verified stop`, async ({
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
      let pending = false;
      const commands: { kind: string; mapId?: string; revision?: string; point?: number[] }[] = [];
      await page.route('**/api/v1/drive', route => {
        expect(route.request().method()).toBe('GET');
        return route.fulfill({
          json: { available: true, goToAvailable: true, navigationPending: pending, stopUncertain: false },
        });
      });
      await page.route('**/api/v1/commands', route => {
        const body = route.request().postDataJSON();
        commands.push(body.command);
        pending = body.command.kind === 'goTo';
        return route.fulfill({ json: { id: body.id, status: pending ? 'accepted' : 'verified' } });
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
      expect(Math.abs(commands[0].point![0] - 277)).toBeLessThanOrEqual(3);
      expect(Math.abs(commands[0].point![1] - 224)).toBeLessThanOrEqual(3);
      await expect(dialog.locator('.drive-target-status')).toContainText('arrival is not verified');
      if (phase === 'idle') await expect(dock).toBeDisabled();
      await expect(dialog.getByRole('button', { name: 'Forward', exact: true })).toBeDisabled();
      await dialog.getByRole('button', { name: 'Stop', exact: true }).click();
      await expect.poll(() => commands.map(c => c.kind)).toEqual(['goTo', 'stop']);
      await expect(dialog.getByRole('button', { name: 'Forward', exact: true })).toBeEnabled();
    });
  }

async function dockedRobot(
  page: Page,
  drive: {
    post: (body: unknown) => { status?: number; json: unknown };
    stopUncertain?: () => boolean;
    coordinationArmed?: boolean;
  },
) {
  const snapshot = {
    phase: 'docked' as const,
    battery: 80,
    coordinationArmed: drive.coordinationArmed === true,
    activeMap: 'main',
    navigationMap: 'main',
    maps: [{ id: 'main', name: 'Main floor', revision: 'v1' }],
  };
  await mockBridge(page, snapshot);
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({ json: { ...demoMaps.main, deviceId: device.id, revision: 'v1' } }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/main/view', route => route.fulfill({ json: null }));
  const commands: string[] = [];
  const posts: unknown[] = [];
  await page.route('**/api/v1/commands', route => {
    const body = route.request().postDataJSON();
    commands.push(body.command.kind);
    return route.fulfill({ json: { id: body.id, status: 'verified' } });
  });
  await page.route('**/api/v1/drive', route => {
    if (route.request().method() === 'GET')
      return route.fulfill({
        json: {
          available: true,
          goToAvailable: true,
          leaveDockAvailable: true,
          stopUncertain: drive.stopUncertain?.() ?? false,
        },
      });
    const body = route.request().postDataJSON();
    posts.push(body);
    return route.fulfill(drive.post(body));
  });
  const publish = (next: Partial<Snapshot>) =>
    page.evaluate(
      value =>
        window.dispatchEvent(
          new MessageEvent('mock-drive-snapshot', {
            data: JSON.stringify(value),
          }),
        ),
      { ...emptySnapshot, connection: 'online', device, ...snapshot, ...next },
    );
  return { commands, posts, publish };
}

test('leaving the dock is one direct request without a point, and the home tool is hidden while docked', async ({
  page,
}) => {
  const { commands, posts, publish } = await dockedRobot(page, {
    post: () => ({ json: { state: 'leaveDockAcknowledged' } }),
  });
  await page.goto('/');
  await expect(page.locator('.dashboard .map-canvas')).toBeVisible();
  const exit = page
    .locator('.dashboard .drive-header-actions')
    .getByRole('button', { name: 'Leave the dock', exact: true });
  const home = page.getByRole('button', { name: 'Return to charging dock', exact: true });
  await expect(exit).toBeEnabled();
  await expect(home).toHaveCount(0);
  await exit.click();
  await expect.poll(() => posts).toEqual([{ action: 'leaveDock', device: device.id }]);
  await expect(
    page.getByText(
      'The robot is leaving the dock and will stop in front of it. It may announce remote control and run its fan.',
    ),
  ).toBeVisible();
  await expect(exit).toBeDisabled();
  expect(commands).toEqual([]);
  // Off the dock and at rest: the notice ends, the exit tool goes and the home tool takes its place.
  await publish({ phase: 'idle' });
  await expect(page.getByText(/is leaving the dock/)).toHaveCount(0);
  await expect(exit).toHaveCount(0);
  await expect(home.first()).toBeEnabled();
  expect(posts).toHaveLength(1);
});

test('manual drive offers the same direct exit from the dock and no point picker for it', async ({ page }) => {
  const { commands, posts } = await dockedRobot(page, { post: () => ({ json: { state: 'leaveDockAcknowledged' } }) });
  await page.goto('/');
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  await expect(dialog.getByRole('button', { name: 'Return to charging dock', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Leave the dock', exact: true }).click();
  await expect(dialog.getByText('Choose a clear point outside the dock')).toHaveCount(0);
  await expect(dialog.locator('.drive-target-status')).toContainText('The robot is leaving the dock');
  // The robot moves by itself meanwhile: no steering until it is out and at rest.
  await expect(dialog.getByRole('button', { name: 'Forward', exact: true })).toBeDisabled();
  expect(posts).toEqual([{ action: 'leaveDock', device: device.id }]);
  expect(commands).toEqual([]);
});

test('a refused exit names the cause when the service knows it, and an unconfirmed stop keeps the interlock message', async ({
  page,
}) => {
  let uncertain = false;
  let reply: { status?: number; json: unknown } = { status: 409, json: { reason: 'robotNotReady' } };
  const { posts } = await dockedRobot(page, { post: () => reply, stopUncertain: () => uncertain });
  await page.goto('/');
  const exit = page
    .locator('.dashboard .drive-header-actions')
    .getByRole('button', { name: 'Leave the dock', exact: true });
  await expect(exit).toBeEnabled();
  await exit.click();
  await expect(page.getByRole('alert').filter({ hasText: 'The robot is not ready to leave' })).toBeVisible();
  await expect(exit).toBeEnabled();
  reply = { status: 409, json: { reason: 'activeRunConflict' } };
  await exit.click();
  await expect(page.getByRole('alert').filter({ hasText: 'A shared plan controls the robot' })).toBeVisible();
  reply = { status: 409, json: {} };
  await exit.click();
  await expect(page.getByRole('alert').filter({ hasText: 'The leave-dock command was refused' })).toBeVisible();
  uncertain = true;
  reply = { json: { state: 'uncertain' } };
  await exit.click();
  await expect(page.getByRole('alert').filter({ hasText: 'Leaving the dock was not confirmed' })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'Stop could not be verified' })).toBeVisible();
  expect(posts).toHaveLength(4);
});

test('a robot coordinated across computers can still leave its dock, while arrow steering stays blocked', async ({
  page,
}) => {
  const { posts } = await dockedRobot(page, {
    post: () => ({ json: { state: 'leaveDockAcknowledged' } }),
    coordinationArmed: true,
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  await expect(
    dialog.getByText('Arrow-key driving is unavailable while this robot is coordinated across computers.'),
  ).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Forward', exact: true })).toBeDisabled();
  const exit = dialog.getByRole('button', { name: 'Leave the dock', exact: true });
  await expect(exit).toBeEnabled();
  await exit.click();
  await expect.poll(() => posts).toEqual([{ action: 'leaveDock', device: device.id }]);
});

test('manual-drive home tool sends the existing dock command without a map and can stop a return', async ({ page }) => {
  await mockBridge(page, { phase: 'idle', battery: 80, activeMap: null, navigationMap: null });
  await page.route('**/api/v1/drive', route => {
    expect(route.request().method()).toBe('GET');
    return route.fulfill({ json: { available: true, goToAvailable: true, stopUncertain: false } });
  });
  const commands: string[] = [];
  await page.route('**/api/v1/commands', route => {
    const body = route.request().postDataJSON();
    commands.push(body.command.kind);
    return route.fulfill({ json: { id: body.id, status: 'verified' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  const home = dialog.getByRole('button', { name: 'Return to charging dock', exact: true });
  await expect(dialog.getByRole('button', { name: 'Go to point', exact: true })).toBeDisabled();
  await expect(home).toBeEnabled();
  await home.click();
  await expect.poll(() => commands).toEqual(['dock']);
  await expect(dialog.locator('.drive-target-status')).toContainText('Return to dock command acknowledged');
  await dialog.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect.poll(() => commands).toEqual(['dock', 'stop']);
});

test('the new driving console follows the selected palette, including held and stop controls', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await mockBridge(page, {
    phase: 'idle',
    activeMap: 'main',
    maps: [{ id: 'main', name: 'Main floor', revision: 'v1' }],
  });
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({ json: { ...demoMaps.main, deviceId: device.id, revision: 'v1' } }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/main/view', route => route.fulfill({ json: null }));
  await page.route('**/api/v1/drive', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { available: true, stopUncertain: false } });
    const { action } = route.request().postDataJSON();
    return route.fulfill({
      json:
        action === 'arm'
          ? { lease: 'fixture' }
          : action === 'stop'
            ? { state: 'stopAcknowledged' }
            : { accepted: true },
    });
  });
  await page.goto('/');
  const root = page.locator('html');
  const toggle = page.locator('.dreame-theme-toggle:visible');
  const launcher = page.getByRole('button', { name: 'Manual drive', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  const forward = dialog.getByRole('button', { name: 'Forward', exact: true });
  const stop = dialog.getByRole('button', { name: 'Stop', exact: true });
  for (const viewport of [
    { width: 1440, height: 930 },
    { width: 850, height: 800 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    for (const mode of ['light', 'dark'] as const) {
      if ((await root.getAttribute('data-theme')) !== mode) await toggle.click();
      await expect(root).toHaveAttribute('data-theme', mode);
      const dark = mode === 'dark';
      await expect(launcher).toHaveCSS('background-color', dark ? 'rgb(41, 74, 59)' : 'rgb(230, 243, 233)');
      await launcher.click();
      await page.mouse.move(0, 0);
      await expect(dialog).toBeVisible();
      await expect(dialog.locator('.drive-preview-map .map-stage')).toHaveCSS(
        'background-color',
        dark ? 'rgb(38, 51, 47)' : 'rgb(247, 248, 249)',
      );
      await expect(dialog.locator('.drive-console')).toHaveCSS(
        'background-color',
        dark ? 'rgb(25, 39, 35)' : 'rgb(251, 252, 250)',
      );
      await expect(forward).toHaveCSS('background-color', dark ? 'rgb(29, 44, 39)' : 'rgb(255, 255, 255)');
      await expect(stop).toHaveCSS('background-color', dark ? 'rgb(72, 44, 42)' : 'rgb(250, 240, 237)');
      await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
      await page.keyboard.down('ArrowUp');
      try {
        await expect(forward).toHaveAttribute('data-held', 'true');
        await expect(forward).toHaveCSS('background-color', dark ? 'rgb(139, 212, 174)' : 'rgb(36, 102, 76)');
        await expect(forward).toHaveCSS('color', dark ? 'rgb(20, 32, 29)' : 'rgb(255, 255, 255)');
        await expect(dialog.locator('.drive-status')).toHaveText('Sending direction…');
      } finally {
        await page.keyboard.up('ArrowUp');
      }
      await expect(dialog.locator('.drive-status')).toHaveText('The stop command was acknowledged.');
      await expect(forward).not.toHaveAttribute('data-held', 'true');
      await dialog.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      // The pointer may now be over the launcher; keep its hover state out of the next assertion.
      await page.mouse.move(0, 0);
    }
  }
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
  await expect(card.getByText('Estimate, each stage weighted equally')).toBeVisible();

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
    cleaningTask: { ...vacuum, activity: 'mop', stage: 2 },
  });
  await expect(card.locator('.cleaning-progress-stage')).toHaveText('Stage 2 of 2 · Mop');
  await expect(card.getByText('Washing pads')).toBeVisible();
  await expect(card.getByRole('progressbar')).toHaveCount(0);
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
  await expect(card.getByText('הניקיון הושהה')).toBeVisible();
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

test('failed map preference saves survive a reload and retry the newer rotation', async ({ page }) => {
  await mockBridge(page, { activeMap: '1', maps: [{ id: '1', name: 'Main', revision: 'a' }] });
  await page.route('**/api/v1/maps/1?*', route =>
    route.fulfill({ json: { ...demoMaps.main, deviceId: device.id, id: '1', revision: 'a', rotation: 0 } }),
  );
  let fail = true;
  let remote = { zoom: 1, rotation: 0, offset: [0, 0] };
  await page.route('**/api/v1/devices/test-robot/maps/1/view', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: remote });
    if (fail) return route.fulfill({ status: 500 });
    remote = route.request().postDataJSON();
    return route.fulfill({ json: remote });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Rotate clockwise' }).click();
  await expect(page.getByRole('button', { name: /Map view could not be saved/ })).toBeVisible();
  await page.reload();
  await expect(page.locator('.orientation')).toContainText('90°');
  const retry = page.getByRole('button', { name: /Map view could not be saved/ });
  await expect(retry).toBeVisible();
  await expect(retry).toContainText('HTTP 500');
  fail = false;
  await retry.click();
  await expect.poll(() => remote.rotation).toBe(90);
});

test('a map view confirmation that is oversized or not JSON is not taken as saved', async ({ page }) => {
  await mockBridge(page, { activeMap: '1', maps: [{ id: '1', name: 'Main', revision: 'a' }] });
  await page.route('**/api/v1/maps/1?*', route =>
    route.fulfill({ json: { ...demoMaps.main, deviceId: device.id, id: '1', revision: 'a', rotation: 0 } }),
  );
  let reply: 'oversized' | 'text' | 'echo' = 'oversized';
  let remote = { zoom: 1, rotation: 0, offset: [0, 0] };
  await page.route('**/api/v1/devices/test-robot/maps/1/view', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: remote });
    const saved = route.request().postDataJSON();
    if (reply === 'echo') {
      remote = saved;
      return route.fulfill({ json: saved });
    }
    if (reply === 'text') return route.fulfill({ status: 200, contentType: 'text/plain', body: 'saved' });
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...saved, padding: 'x'.repeat(70 * 1024) }),
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Rotate clockwise' }).click();
  const retry = page.getByRole('button', { name: /Map view could not be saved/ });
  await expect(retry).toBeVisible();
  reply = 'text';
  await retry.click();
  await expect(retry).toBeVisible();
  reply = 'echo';
  await retry.click();
  await expect.poll(() => remote.rotation).toBe(90);
  await expect(retry).toHaveCount(0);
});

test('a delayed remote view keeps a measured warm map fixed until explicitly applied', async ({ page }) => {
  await mockBridge(page, { activeMap: '1', maps: [{ id: '1', name: 'Main', revision: 'a' }] });
  await page.addInitScript(() => {
    localStorage.setItem(
      'dreame.mapView.test-robot.1',
      JSON.stringify({ rotation: 90, zoom: 1, offset: [0, 0], changedAt: 10 }),
    );
  });
  await page.route('**/api/v1/maps/1?*', route =>
    route.fulfill({ json: { ...demoMaps.main, deviceId: device.id, id: '1', revision: 'a', rotation: 0 } }),
  );
  const remote = { zoom: 1.4, rotation: 180, offset: [0.1, 0.1], changedAt: 20 };
  const delayed = Promise.withResolvers<void>();
  await page.route('**/api/v1/devices/test-robot/maps/1/view', async route => {
    await delayed.promise;
    await route.fulfill({ json: remote });
  });
  try {
    await page.goto('/');
    // Freeze the viewport for this preference test. Font and dashboard layout
    // can legitimately resize the canvas while the delayed read is outstanding.
    await page.addStyleTag({ content: '.dashboard .map-stage { flex: none; height: 640px; }' });
    await expect(page.locator('.orientation')).toContainText('90°');
    const projection = page.locator('.map-canvas > g[transform]').first();
    await expect(projection).toHaveAttribute('transform', /^translate\([\d.]+ 319\) rotate\(90\)/);
    const original = await projection.getAttribute('transform');
    delayed.resolve();
    await expect
      .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('dreame.mapView.test-robot.1')!).changedAt))
      .toBe(20);
    await expect(page.locator('.orientation')).toContainText('90°');
    await expect(projection).toHaveAttribute('transform', original!);
    await page.getByRole('button', { name: 'Apply newer map view' }).click();
    await expect(page.locator('.orientation')).toContainText('180°');
    await expect(projection).not.toHaveAttribute('transform', original!);
  } finally {
    delayed.resolve();
  }
});

test('a concurrent save keeps the local view visible and offers the server view', async ({ page, context }) => {
  const second = await context.newPage();
  const snapshot = { activeMap: '1', maps: [{ id: '1', name: 'Main', revision: 'a' }] };
  await mockBridge(page, snapshot);
  await mockBridge(second, snapshot);
  await context.route('**/api/v1/maps/1?*', route =>
    route.fulfill({ json: { ...demoMaps.main, deviceId: device.id, id: '1', revision: 'a', rotation: 0 } }),
  );
  let remote = { zoom: 1, rotation: 0, offset: [0, 0], changedAt: 0 };
  let release!: () => void;
  const delayed = new Promise<void>(resolve => {
    release = resolve;
  });
  await context.route('**/api/v1/devices/test-robot/maps/1/view', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: remote });
    const next = route.request().postDataJSON();
    if (next.rotation === 90) await delayed;
    if (next.changedAt <= remote.changedAt) return route.fulfill({ status: 409, json: remote });
    remote = next;
    return route.fulfill({ json: remote });
  });
  await Promise.all([page.goto('/'), second.goto('/')]);
  await page.getByRole('button', { name: 'Rotate clockwise' }).click();
  await second.getByRole('button', { name: 'Rotate counterclockwise' }).click();
  await expect.poll(() => remote.rotation).toBe(270);
  release();
  await expect(page.getByText('The view was not saved because another window updated it.')).toBeVisible();
  await expect(page.locator('.orientation')).toContainText('90°');
  await page.getByRole('button', { name: 'Apply newer map view' }).click();
  await expect(page.locator('.orientation')).toContainText('270°');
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

test('dashboard control width is keyboard adjustable and survives reload', async ({ page }) => {
  await page.goto('/');
  const panel = page.locator('.controls');
  const before = (await panel.boundingBox())!.width;
  await page.getByRole('separator').press('ArrowRight');
  await expect.poll(async () => (await panel.boundingBox())!.width).toBeGreaterThan(before);
  const after = (await panel.boundingBox())!.width;
  await page.reload();
  await expect.poll(async () => (await panel.boundingBox())!.width).toBe(after);
});

test('a saved room group restores selection and passes before a separate start action', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'חדרים', exact: true }).click();
  await page.getByRole('button', { name: 'סלון', exact: true }).click();
  await page.getByRole('button', { name: 'פינת אוכל', exact: true }).click();
  await page.getByRole('button', { name: /סבבים/ }).click();
  await page.getByRole('button', { name: 'קבוצות שמורות' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('שם הקבוצה').fill('ערב');
  await dialog.getByRole('button', { name: 'שמירה' }).click();
  await page.reload();
  await page.getByRole('button', { name: 'חדרים', exact: true }).click();
  await page.getByRole('button', { name: 'קבוצות שמורות' }).click();
  await dialog.getByRole('button', { name: 'ערב', exact: true }).click();
  await expect(page.getByRole('button', { name: 'סלון', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'התחל ניקיון', exact: true })).toBeEnabled();
});

test('a service-backed shortcut survives a room rename and is blocked when its room disappears', async ({ page }) => {
  const floor = { id: '1', name: 'Main floor', revision: 'a' };
  const snapshot = { ...emptySnapshot, connection: 'online', phase: 'docked', device, activeMap: '1', maps: [floor] };
  const map = { ...demoMaps.main, id: '1', revision: 'a', rooms: [...demoMaps.main.rooms] };
  await mockBridge(page);
  await page.route('**/api/v1/session', route =>
    route.fulfill({ json: { csrf: 'test', devices: [device], snapshot } }),
  );
  await page.route('**/api/v1/maps/1?*', route => route.fulfill({ json: { ...map, deviceId: device.id } }));
  let shortcuts: unknown[] = [];
  await page.route('**/api/v1/devices/test-robot/maps/1/shortcuts', route => {
    if (route.request().method() === 'POST') {
      const change = route.request().postDataJSON();
      expect(change.kind).toBe('save');
      shortcuts = [change.shortcut];
    }
    return route.fulfill({ json: shortcuts });
  });
  await page.route('**/api/v1/commands', () => {
    throw new Error('A shortcut must not send a robot command');
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Rooms', exact: true }).click();
  await page.locator('[data-room-shape="1"]').click();
  const shortcut = page.getByRole('button', { name: 'Saved groups' });
  await shortcut.click();
  await page.getByRole('dialog').getByLabel('Group name').fill('Evening');
  await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  floor.revision = map.revision = 'b';
  map.rooms[0] = { ...map.rooms[0], name: 'Renamed living area' };
  await page.reload();
  await page.getByRole('button', { name: 'Rooms', exact: true }).click();
  await shortcut.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Evening', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  floor.revision = map.revision = 'c';
  map.rooms = map.rooms.slice(1);
  await page.reload();
  await page.getByRole('button', { name: 'Rooms', exact: true }).click();
  await shortcut.click();
  await expect(page.getByRole('dialog').getByText(/rooms changed/i)).toBeVisible();
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Evening', exact: true })).toBeDisabled();
});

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
    await expect(quick).toHaveCSS('background-color', theme === 'dark' ? 'rgb(48, 61, 69)' : 'rgb(237, 241, 244)');
    await expect(quick).toHaveCSS('color', theme === 'dark' ? 'rgb(196, 212, 223)' : 'rgb(67, 89, 104)');
    await expect(quick).toHaveCSS('box-shadow', /-3px.*inset/);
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

test('extended robot settings remain read-only while the robot is working', async ({ page }) => {
  await mockBridge(page, {
    phase: 'cleaning',
    workActive: true,
    canCancel: true,
    deviceSettings: { ...Object.fromEntries(extendedSettings.map(([kind]) => [kind, false])), childLock: false },
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  for (const [, label] of extendedSettings) {
    const control = page.getByRole('switch', { name: label, exact: true });
    await expect(control).toHaveAttribute('aria-checked', 'false');
    await expect(control).toBeDisabled();
  }
  await expect(page.getByRole('switch', { name: 'Child lock', exact: true })).toBeEnabled();
});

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

test('advanced levels are hidden when unreported and disabled while cleaning', async ({ page }) => {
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
  await expect(page.getByRole('combobox', { name: 'Battery charge limit', exact: true })).toBeDisabled();
  await expect(page.getByRole('combobox', { name: 'Mop temperature during cleaning', exact: true })).toHaveCount(0);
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
] as const) {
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

test('station maintenance is unavailable while busy or not reported by the engine', async ({ page }) => {
  await mockBridge(page, {
    phase: 'stationBusy',
    workActive: true,
    canCancel: false,
    stationStatus: 'stationDrainingWater',
    stationMaintenance: [{ kind: 'drainRobotWater', available: false }],
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Water system and dock maintenance' });
  await expect(panel.getByRole('button', { name: 'Empty robot water tank' })).toBeDisabled();
  await expect(panel.getByRole('status')).toHaveText('Draining water');
  await page.getByRole('button', { name: 'Dock station', exact: true }).click();
  await expect(panel.getByRole('status')).toHaveText('Draining water');
  await expect(panel.getByRole('button', { name: 'Empty robot water tank' })).toBeDisabled();
  await page.evaluate(
    snapshot => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(snapshot) })),
    { ...emptySnapshot, connection: 'online', phase: 'docked', device, stationMaintenance: [] },
  );
  await expect(panel).toHaveCount(0);
});

test('station service during cleaning never sends a task replacement', async ({ page }) => {
  await mockBridge(page, {
    phase: 'cleaning',
    workActive: true,
    canCancel: true,
    station: ['wash', 'empty'],
    stationAfterCancel: ['wash', 'empty', 'dry'],
  });
  const sent: string[] = [];
  await page.route('**/api/v1/commands', async route => {
    const body = route.request().postDataJSON();
    expect(body.interrupt).toBeUndefined();
    sent.push(body.command.kind);
    await route.fulfill({ json: { id: body.id, status: 'accepted' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Wash pads and continue cleaning', exact: true }).click();
  await expect.poll(() => sent).toEqual(['wash']);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: 'Empty dust and continue cleaning', exact: true }).click();
  await expect.poll(() => sent).toEqual(['wash', 'empty']);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('a legacy bridge offering station service only after cancellation cannot cancel cleaning', async ({ page }) => {
  await mockBridge(page, {
    phase: 'cleaning',
    workActive: true,
    canCancel: true,
    station: [],
    stationAfterCancel: ['wash', 'empty'],
  });
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Wash pads|Empty dust/ })).toHaveCount(0);
});

test('live area selection sends all retained rectangles in one request', async ({ page }) => {
  await mockBridge(page, { phase: 'idle', activeMap: '1', maps: [{ id: '1', name: 'Main', revision: 'r1' }] });
  await page.route('**/api/v1/maps/1?*', route =>
    route.fulfill({ json: { ...demoMaps.main, id: '1', deviceId: device.id, revision: 'r1' } }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/*/view', route => route.fulfill({ json: null }));
  const sent: unknown[] = [];
  await page.route('**/api/v1/commands', route => {
    const body = route.request().postDataJSON();
    sent.push(body.command);
    return route.fulfill({ json: { id: body.id, status: 'verified' } });
  });
  await page.goto('/');
  await expect(page.locator('.map-canvas')).toBeVisible();
  await page.getByRole('button', { name: 'Area', exact: true }).click();
  const zones = page.locator('.selected-zone');
  async function draw(x: number, y: number) {
    const box = (await page.locator('.map-canvas').boundingBox())!;
    await page.mouse.move(box.x + box.width * x, box.y + box.height * y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * (x + 0.11), box.y + box.height * (y + 0.13), { steps: 5 });
    await page.mouse.up();
  }
  await draw(0.34, 0.34);
  await draw(0.53, 0.34);
  await draw(0.42, 0.55);
  await expect(zones).toHaveCount(3);
  await page.getByRole('button', { name: 'Remove area 2', exact: true }).click();
  await expect(zones).toHaveCount(2);
  expect(sent).toEqual([]);
  const bounds = await zones.evaluateAll(rects =>
    rects.map(rect => {
      const [x, y, w, h] = ['x', 'y', 'width', 'height'].map(attr => Number(rect.getAttribute(attr)));
      return [x, y, x + w, y + h];
    }),
  );
  await page.getByRole('button', { name: 'Start cleaning', exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  const command = sent[0] as { kind: string; mapId: string; revision: string; passes: number; zones: number[][] };
  expect(command).toMatchObject({ kind: 'zone', mapId: '1', revision: 'r1', passes: 1 });
  expect(command.zones).toHaveLength(2);
  command.zones.forEach((zone, i) => zone.forEach((value, j) => expect(value).toBeCloseTo(bounds[i][j], 7)));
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

test('settings disclose a different bridge release rather than silently blaming missing robot capabilities', async ({
  page,
}) => {
  await mockBridge(page, { deviceSettings: { volume: 55 } }, '0.0.1');
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const alert = page.getByRole('alert', { name: 'Dreame versions do not match' });
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('0.0.1');
  await expect(alert).toContainText(releaseManifest.version);
  await expect(page.getByRole('switch', { name: 'Enable quiet hours' })).toHaveCount(0);
});

test('a matching release exposes reported legacy quiet hours without a version warning', async ({ page }) => {
  await mockBridge(
    page,
    {
      deviceSettings: {
        dndReadUnavailable: false,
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
  await mockBridge(page, { deviceSettings: { volume: 55, dndReadUnavailable: true } });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  await expect(page.getByText(/No valid quiet-hours data was received/)).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Enable quiet hours' })).toHaveCount(0);
  await page.evaluate(
    snapshot => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(snapshot) })),
    {
      ...emptySnapshot,
      connection: 'online',
      phase: 'docked',
      device,
      deviceSettings: {
        volume: 55,
        dndReadUnavailable: false,
        dndSchedule: { source: 'legacy', enabled: false, start: '22:00', end: '08:00' },
      },
    },
  );
  await expect(page.getByText(/No valid quiet-hours data was received/)).toHaveCount(0);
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

// Real React reconciliation regression: the voice and settings panels share a
// robot, not a sibling key. Exercise live updates and conditional siblings with
// the matching release (no warning) and mismatched release (warning present).
for (const matching of [true, false]) {
  test(`settings panels remain unique through live updates (${matching ? 'matching' : 'different'} release)`, async ({
    page,
  }) => {
    const initial: Snapshot = {
      ...emptySnapshot,
      connection: 'online',
      phase: 'docked',
      device,
      deviceSettings: { volume: 55, dndReadUnavailable: true },
    };
    await mockBridge(page, initial, matching ? releaseManifest.version : '0.0.1');
    await page.route('**/health', route => route.fulfill({ json: { service: 'dreame-bridge', supervised: true } }));
    const sent: unknown[] = [];
    await page.route('**/api/v1/commands', route => {
      if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
      const body = route.request().postDataJSON();
      sent.push(body.command);
      return route.fulfill({ json: { id: body.id, status: 'verified' } });
    });
    const duplicateKeys: string[] = [];
    page.on('console', message => {
      if (/two children with the same key|encountered two children/i.test(message.text()))
        duplicateKeys.push(message.text());
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const panel = page.getByRole('region', { name: 'Robot settings', exact: true });
    const voice = page.locator('.voice-settings-column > .voice-settings');
    const quiet = panel.getByRole('button', { name: 'Quiet hours & charging', exact: true });
    const start = panel.getByLabel('Quiet hours start', { exact: true });
    const warning = page.getByRole('alert', { name: 'Dreame versions do not match' });
    async function unique() {
      await expect(page.locator('.robot-settings')).toHaveCount(1);
      await expect(page.locator('#robot-settings-heading')).toHaveCount(1);
      await expect(voice).toHaveCount(1);
      await expect(panel).toHaveCount(1);
      await expect(quiet).toHaveCount(1);
      await expect(page.locator('#robot-settings-quiet')).toHaveCount(1);
      await expect(panel.getByRole('button', { name: 'Expand all settings', exact: true })).toHaveCount(1);
      await expect(warning).toHaveCount(matching ? 0 : 1);
    }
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
    await expect(voice).toBeVisible();
    await unique();
    await quiet.click();
    await expect(panel.getByText(/No valid quiet-hours data was received/)).toBeVisible();
    const recovered: Snapshot = {
      ...initial,
      deviceSettings: {
        volume: 56,
        dndReadUnavailable: false,
        dndSchedule: { source: 'legacy', enabled: true, start: '22:00', end: '08:00' },
      },
    };
    await publish(recovered);
    await expect(start).toHaveValue('22:00');
    await unique();
    await start.fill('23:30');
    // Remove the conditional Locate robot panel, then restore it. A routine
    // snapshot must not reset an unsaved quiet-hours draft or leave stale DOM.
    await publish({ ...recovered, deviceSettings: { ...recovered.deviceSettings, volume: null } });
    await expect(page.getByRole('button', { name: 'Locate robot', exact: true })).toHaveCount(0);
    await expect(start).toHaveValue('23:30');
    await unique();
    await publish({ ...recovered, deviceSettings: { ...recovered.deviceSettings, volume: 57 } });
    await expect(panel.getByRole('slider', { name: /Voice volume/ })).toHaveValue('57');
    await expect(start).toHaveValue('23:30');
    await unique();
    const toggle = panel.getByRole('switch', { name: 'Enable quiet hours', exact: true });
    await expect(toggle).toHaveCount(1);
    await expect(toggle).toBeEnabled();
    expect(sent).toEqual([]);
    await panel.getByRole('button', { name: 'Save start time', exact: true }).click();
    await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind: 'dndStart', value: '23:30' } }]);
    await unique();
    // The same workspace must not retain the old robot's controls or draft.
    const other = { ...device, id: 'other-robot', name: 'Other robot' };
    await publish({
      ...initial,
      device: other,
      deviceSettings: { dndSchedule: { source: 'legacy', enabled: false, start: '21:00', end: '07:00' } },
    });
    await expect(start).toHaveValue('21:00');
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await unique();
    expect(duplicateKeys).toEqual([]);
    expect(sent).toHaveLength(1);
  });
}

test('settings groups are capability-driven, searchable and keep the previous expansion state', async ({ page }) => {
  await mockBridge(page, {
    deviceSettings: {
      volume: 55,
      childLock: false,
      carpetBoost: true,
      autoDry: true,
      smartDrying: false,
      silentDrying: false,
      dryingTime: 3,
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
  const panel = page.getByRole('region', { name: 'Robot settings', exact: true });
  const general = panel.getByRole('button', { name: 'General & safety', exact: true });
  const carpets = panel.getByRole('button', { name: 'Carpets & pads', exact: true });
  const drying = panel.getByRole('button', { name: 'Dock · pad drying', exact: true });
  await expect(panel.locator('[data-settings-group]')).toHaveCount(3);
  await expect(general).toHaveAttribute('aria-expanded', 'true');
  await expect(carpets).toHaveAttribute('aria-expanded', 'false');
  await expect(drying).toHaveAttribute('aria-expanded', 'false');
  await carpets.press('Enter');
  await expect(carpets).toHaveAttribute('aria-expanded', 'true');
  const search = panel.getByRole('textbox', { name: 'Search robot settings' });
  await search.fill('PAD drying duration');
  await expect(drying).toHaveAttribute('aria-expanded', 'true');
  await expect(general).not.toBeVisible();
  await expect(carpets).not.toBeVisible();
  await expect(panel.getByRole('combobox', { name: 'Pad drying duration' })).toHaveValue('3');
  await expect(panel.getByRole('switch', { name: 'Automatic pad drying' })).toBeVisible();
  await search.fill('nonexistent xyz');
  await expect(panel.getByRole('status')).toHaveText('No matching groups. Try another word.');
  await panel.getByRole('button', { name: 'Clear settings search' }).click();
  await expect(search).toBeFocused();
  await expect(general).toHaveAttribute('aria-expanded', 'true');
  await expect(carpets).toHaveAttribute('aria-expanded', 'true');
  await expect(drying).toHaveAttribute('aria-expanded', 'false');
  await panel.getByRole('button', { name: 'Collapse all settings' }).click();
  await expect(panel.locator('.robot-settings-group-body:visible')).toHaveCount(0);
  await panel.getByRole('button', { name: 'Expand all settings' }).click();
  await expect(panel.locator('.robot-settings-group-body:visible')).toHaveCount(3);
  expect(sent).toEqual([]);
});

test('folding and filtering keep a quiet-window draft but a newer revision discards it', async ({ page }) => {
  const revision = '12345678-1234-5678-9abc-123456789abc';
  const task = { id: 1, enabled: true, start: '22:00', end: '08:00', weekdays: 127 };
  await mockBridge(page, {
    deviceSettings: { volume: 55, dndTaskList: { revision, tasks: [task], managementSupported: true } },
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
  const quiet = page.getByRole('button', { name: 'Quiet hours & charging', exact: true });
  await quiet.click();
  const quietWindow = page.getByRole('group', { name: 'Quiet window 1', exact: true });
  const start = quietWindow.getByLabel('Quiet hours start', { exact: true });
  const save = quietWindow.getByRole('button', { name: 'Save quiet hours' });
  await start.fill('23:30');
  await quiet.click();
  await expect(start).not.toBeVisible();
  await quiet.click();
  await expect(start).toHaveValue('23:30');
  await expect(save).toBeEnabled();
  const search = page.getByRole('textbox', { name: 'Search robot settings' });
  await search.fill('voice volume');
  await expect(start).not.toBeVisible();
  await search.press('Escape');
  await expect(start).toHaveValue('23:30');
  await quiet.click();
  await page.evaluate(
    snapshot => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(snapshot) })),
    {
      ...emptySnapshot,
      device,
      connection: 'online',
      phase: 'docked',
      deviceSettings: {
        volume: 55,
        dndTaskList: {
          revision: '12345678-1234-5678-9abc-123456789abd',
          tasks: [{ ...task, start: '21:30' }],
          managementSupported: true,
        },
      },
    },
  );
  await quiet.click();
  await expect(start).toHaveValue('21:30');
  await expect(save).toBeDisabled();
  expect(sent).toEqual([]);
});

// A fully featured robot can report more controls than fit on any desktop.
// The workspace must scroll, not the whole page, and neither column may be clipped.
test('expanded robot settings scroll inside the desktop workspace and remain reachable on mobile', async ({ page }) => {
  const deviceSettings: Snapshot['deviceSettings'] = {
    volume: 55,
    childLock: false,
    carpetBoost: true,
    carpetStrategy: 'adaptive',
    autoMountMop: true,
    cleanCarpetsFirst: true,
    sideBrushCarpetRotate: true,
    resumeCleaning: true,
    customizedCleaning: false,
    selfClean: true,
    smartMopWashing: false,
    waterTemperature: 'warm',
    autoAddDetergent: true,
    autoDry: true,
    silentDrying: false,
    mopExtend: true,
    mopExtendFrequency: 'standard',
    sideReach: true,
    collisionAvoidance: true,
    intensiveCarpet: true,
    floorDirection: true,
    gapCleaning: true,
    mopUnderFurniture: true,
    fillLight: true,
    petFocusedCleaning: false,
    offPeakCharging: { enabled: false, start: '22:00', end: '08:00' },
    dndSchedule: { source: 'task', enabled: true, start: '23:00', end: '07:00' },
    dndDisableResumeCleaning: true,
    dndDisableAutoEmpty: true,
    dndReduceVolume: false,
  };
  await mockBridge(page, { deviceSettings });
  await page.setViewportSize({ width: 1024, height: 600 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  const workspace = page.locator('.content[data-page="settings"]');
  const volume = workspace.getByRole('slider', { name: /Voice volume/ });
  const last = workspace.getByRole('switch', { name: 'Reduce volume during quiet hours', exact: true });
  await expect(volume).toBeInViewport({ ratio: 1 });
  for (const viewport of [
    { width: 1024, height: 600 },
    { width: 1440, height: 930 },
    { width: 800, height: 600 },
  ]) {
    await page.setViewportSize(viewport);
    await expect
      .poll(() =>
        workspace.evaluate(element => ({
          fits: document.documentElement.scrollHeight <= innerHeight,
          scrollable: element.scrollHeight > element.clientHeight,
          widthFits: element.scrollWidth <= element.clientWidth,
        })),
      )
      .toEqual({ fits: true, scrollable: true, widthFits: true });
    await volume.focus();
    await expect(volume).toBeInViewport({ ratio: 1 });
    await last.focus();
    await expect(last).toBeInViewport({ ratio: 1 });
    expect(await workspace.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await expect(page.locator('.sidebar')).toBeInViewport({ ratio: 1 });
  }
  // Live updates in the same workspace must not send the user back to the top.
  await page.evaluate(
    snapshot => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(snapshot) })),
    {
      ...emptySnapshot,
      connection: 'online',
      phase: 'docked',
      device,
      deviceSettings: { ...deviceSettings, volume: 56 },
    },
  );
  await expect(volume).toHaveValue('56');
  await expect(last).toBeInViewport({ ratio: 1 });
  expect(await workspace.evaluate(element => element.scrollTop)).toBeGreaterThan(0);

  // Switching away removes the desktop scroll constraint; reopening starts at the top.
  await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  await expect(volume).toBeInViewport({ ratio: 1 });
  await expect.poll(() => workspace.evaluate(element => element.scrollTop)).toBe(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expandRobotSettings(page);
  await expect(volume).toBeInViewport({ ratio: 1 });
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
});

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

test('manual drying duration sends a single setting and wash frequency is read-only', async ({ page }) => {
  await mockBridge(page, {
    deviceSettings: {
      autoDry: true,
      smartDrying: false,
      silentDrying: false,
      dryingTime: 3,
      selfClean: true,
      washFrequency: { method: 'area', interval: 15 },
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
  const control = page.getByRole('combobox', { name: 'Pad drying duration', exact: true });
  await expect(control).toBeEnabled();
  await expect(control.locator('option')).toHaveCount(3);
  await expect(page.getByText('By area · 15 m²', { exact: true })).toBeVisible();
  await control.selectOption('4');
  await expect.poll(() => sent).toEqual([{ kind: 'setting', setting: { kind: 'dryingTime', value: 4 } }]);
});

test('pad drying fills a bar by its reported percentage on the main and station pages', async ({ page }) => {
  await mockBridge(page, { phase: 'stationBusy', stationStatus: 'stationDrying', dryingProgress: 42 });
  await page.goto('/');
  const card = page.getByRole('region', { name: 'Drying pads', exact: true });
  const bar = card.getByRole('progressbar', { name: 'Drying progress' });
  // The part that is still to come must be visibly empty, not only named by the number.
  const share = () =>
    bar.evaluate(track => {
      const fill = track.firstElementChild!;
      return {
        filled: Math.round((fill.getBoundingClientRect().width / track.getBoundingClientRect().width) * 100),
        height: fill.getBoundingClientRect().height,
        distinct: getComputedStyle(fill).backgroundColor !== getComputedStyle(track).backgroundColor,
      };
    });
  for (const open of [async () => {}, () => page.getByRole('button', { name: 'Dock station', exact: true }).click()]) {
    await open();
    await expect(card).toContainText('42%');
    await expect(bar).toHaveAttribute('aria-valuenow', '42');
    await expect.poll(share).toEqual({ filled: 42, height: 10, distinct: true });
  }
  const publish = (patch: Partial<Snapshot>) =>
    page.evaluate(
      value => window.dispatchEvent(new MessageEvent('mock-drive-snapshot', { data: JSON.stringify(value) })),
      {
        ...emptySnapshot,
        connection: 'online',
        device,
        phase: 'stationBusy',
        stationStatus: 'stationDrying',
        ...patch,
      } satisfies Snapshot,
    );
  await publish({ dryingProgress: null });
  await expect(card).toContainText('The percentage appears with the robot’s next report');
  await expect(bar).not.toHaveAttribute('aria-valuenow');
  await expect.poll(async () => (await share()).filled).toBe(0);
  await publish({ phase: 'docked', stationStatus: 'stationIdle', dryingProgress: 42 });
  await expect(card).toHaveCount(0);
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
