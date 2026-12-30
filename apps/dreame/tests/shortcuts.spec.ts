import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { demoMaps } from '../apps/web/src/demo';
import type { NativeShortcutDetail, NativeShortcutEdit } from '../packages/api-contracts';
import {
  answerQuestion,
  approval,
  device,
  mockBridge,
  openShortcutEditor,
  startShortcut,
  zoneFixture,
} from './support/dreame-page';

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
          const expected = main[b]![axis]! - main[a]![axis]!;
          if (Math.abs(expected) < 12) continue;
          compared++;
          expect(Math.sign(shown[b]![axis]! - shown[a]![axis]!), `rooms ${rooms[a]}→${rooms[b]} axis ${axis}`).toBe(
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
  await page.goto('/');
  const dialog = await openShortcutEditor(page);
  await dialog.getByRole('button', { name: 'Kitchen', exact: true }).click();
  const start = dialog.getByRole('button', { name: 'Start shortcut', exact: true });
  await startShortcut(page);
  await expect(start).toBeDisabled();
  await dialog.getByRole('button', { name: 'Stop and check', exact: true }).click();
  await answerQuestion(page, 'Stop the current cleaning job', 'Confirm');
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
  await remove.click();
  await answerQuestion(page, 'Delete this shortcut from the robot?\nKitchen', 'Cancel');
  expect(edits).toEqual([]);
  await remove.click();
  await answerQuestion(page, 'Delete this shortcut from the robot?\nKitchen', 'Confirm');
  await expect(panel.getByText('The shortcut was deleted from the robot.')).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Kitchen', exact: true })).toHaveCount(0);
  expect(edits).toEqual([
    { operation: 'delete', id: 32, revision: detail.revision, mapId: floor.id, mapRevision: floor.revision },
  ]);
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

test('X40 whole-home shortcut remains a single home target after editing', async ({ page }) => {
  const floor = { id: '7', name: 'Main floor', revision: 'native-map' };
  await mockBridge(page, { activeMap: floor.id, maps: [floor] });
  await page.route('**/api/v1/maps/7?*', route =>
    route.fulfill({ json: { ...demoMaps.main, id: floor.id, revision: floor.revision, deviceId: device.id } }),
  );

  const task = { roomId: -1, mode: 'both', passes: 1, suction: 'strong', wetness: 32, route: 'standard' } as const;
  const detail: NativeShortcutDetail = {
    shortcut: { id: 34, name: 'Home X40', activity: 'idle' },
    mapId: '7',
    revision: 'a'.repeat(64),
    startSupported: false,
    tasks: [[task]],
  };
  const writes: NativeShortcutEdit[] = [];
  await page.route('**/api/v1/devices/test-robot/native-shortcuts', route => {
    if (route.request().method() === 'POST') {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ json: { status: 'verified', id: 34 } });
    }
    return route.fulfill({
      json: {
        status: 'online',
        shortcuts: [detail.shortcut],
        startBlocked: false,
        writeSupported: true,
        deleteSupported: true,
        writePending: false,
        catalogueRevision: 'b'.repeat(64),
      },
    });
  });
  await page.route('**/api/v1/devices/test-robot/native-shortcuts/34', route => route.fulfill({ json: detail }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Cleaning shortcuts', exact: false }).first().click();
  await page.getByRole('button', { name: 'Home X40', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Edit shortcuts' }).click();
  await expect(dialog.locator('.native-plan-room-card').getByText('Whole home')).toBeVisible();
  await expect(dialog.getByText('#-1')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Edit stages' }).click();
  await expect(dialog.locator('.native-room-picks')).toHaveCount(0);
  await dialog.getByLabel('Passes', { exact: true }).selectOption('2');
  await dialog.getByRole('button', { name: 'Save to robot' }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatchObject({
    operation: 'content',
    id: 34,
    stages: [{ source: 0, rooms: [{ ...task, passes: 2 }] }],
  });
});
