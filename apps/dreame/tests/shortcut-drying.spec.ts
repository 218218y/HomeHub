import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { Snapshot } from '../packages/api-contracts';
import { approval, plainStart, zoneFixture } from './support/dreame-page';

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
