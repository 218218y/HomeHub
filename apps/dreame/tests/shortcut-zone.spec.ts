import { expect, test } from '@playwright/test';
import { emptySnapshot } from '../packages/api-contracts';
import type { Snapshot } from '../packages/api-contracts';
import { approval, device, plainStart, startShortcut, zoneFixture } from './support/dreame-page';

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
  expect(ids[1]).toBe((sent[0]!.native as { request: string }).request);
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
  expect(sent[1]!.holdRun).toBe(ids[0]);
  expect(sent[2]!.run).toBe(ids[0]);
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
  expect(sent[2]!.run).toBe(ids[0]);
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
