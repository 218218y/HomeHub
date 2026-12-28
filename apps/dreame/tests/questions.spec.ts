import { expect, test } from '@playwright/test';
import type { Frame, Page } from '@playwright/test';
import { demoMaps } from '../apps/web/src/demo';
import { emptySnapshot } from '../packages/api-contracts';
import type { SavedLivingKitchen, Snapshot } from '../packages/api-contracts';
import { answerQuestion, device, mockBridge, openShortcutEditor, sites } from './support/dreame-page';

const floor = { id: '7', name: 'Main floor', revision: 'native-map' };
const base: Snapshot = {
  ...emptySnapshot,
  connection: 'online',
  phase: 'docked',
  device,
  activeMap: floor.id,
  maps: [floor],
  coordinationArmed: true,
  mapHoldReady: true,
};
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
const shortcut = {
  shortcut: { id: 32, name: 'Kitchen', activity: 'idle' },
  mapId: floor.id,
  revision: 'a'.repeat(64),
  tasks: null,
  startSupported: false,
};
/** A run of a computer of the home, which holds a temporary area on the map. */
const heldRun = (id: string): Partial<Snapshot> => ({
  exclusionBusy: true,
  workActive: false,
  shortcutReview: true,
  sharedRun: {
    id,
    state: 'cancel_review',
    stage: 0,
    total: 1,
    controlPaused: false,
    mapHold: 'removing',
    nativeHoldControl: true,
    mapHeld: true,
  },
});

/** The robot of the home, with one shortcut and one saved area. Answers everything that was sent to change it. */
async function robot(page: Page, { startBlocked = false, ...patch }: Partial<Snapshot> & { startBlocked?: boolean }) {
  await mockBridge(page, { ...base, coordinationUpdatedAt: Date.now(), ...patch });
  const robotPath = '**/api/v1/devices/test-robot';
  const sent: unknown[] = [];
  await page.route('**/api/v1/maps/7?*', route =>
    route.fulfill({ json: { ...demoMaps.main, ...floor, deviceId: device.id, noGo: [] } }),
  );
  await page.route(`${robotPath}/native-shortcuts`, route => {
    if (route.request().method() === 'POST') {
      sent.push(route.request().postDataJSON());
      return route.fulfill({ json: { id: 32, status: 'verified', deleted: true } });
    }
    return route.fulfill({
      json: {
        status: 'online',
        shortcuts: [shortcut.shortcut],
        startBlocked,
        writeSupported: true,
        deleteSupported: true,
        catalogueRevision: 'b'.repeat(64),
      },
    });
  });
  await page.route(`${robotPath}/native-shortcuts/32`, route => route.fulfill({ json: shortcut }));
  await page.route(`${robotPath}/maps/7/exclusion-plans`, route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [zone] });
    sent.push(route.request().postDataJSON());
    return route.fulfill({ json: { saved: [] } });
  });
  await page.route(`${robotPath}/maps/7/exclusion-run`, route => route.fulfill({ json: { phase: 'idle' } }));
  await page.route('**/api/v1/commands', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    const { id, command, expectedHold } = route.request().postDataJSON();
    sent.push(expectedHold ? { ...command, expectedHold } : command);
    return route.fulfill({ json: { id, status: 'verified' } });
  });
  return sent;
}

const publish = (view: Frame, patch: Partial<Snapshot>) =>
  view.evaluate(
    next =>
      window.dispatchEvent(
        new MessageEvent('mock-drive-snapshot', {
          data: JSON.stringify({ ...next, coordinationUpdatedAt: Date.now() }),
        }),
      ),
    { ...base, ...patch },
  );

const actions = {
  'stopping a shortcut': {
    state: { startBlocked: true },
    open: (view: Frame) => view.getByRole('button', { name: 'Cleaning shortcuts' }).click(),
    button: 'Stop and check',
    question: 'Stop the current cleaning job',
    sent: { kind: 'stop' },
  },
  'verifying the end of a shortcut': {
    state: heldRun('shared-hold'),
    open: async () => {},
    button: 'Cleaning ended, remove the no-go',
    question: 'The robot is idle. Confirm that the shortcut ended',
    sent: { kind: 'stop', expectedHold: 'shared-hold' },
  },
  'verifying the stop of a shortcut': {
    state: { ...heldRun('shared-hold'), phase: 'cleaning', cleaningJob: true, workActive: true },
    open: async () => {},
    button: 'Verify Stop and restore map',
    question: 'Stop the current Dreame shortcut',
    sent: { kind: 'stop', expectedHold: 'shared-hold' },
  },
  'deleting a shortcut': {
    state: {},
    open: async (view: Frame) => {
      const manager = await openShortcutEditor(view);
      await manager.getByRole('button', { name: 'Kitchen', exact: true }).click();
    },
    button: 'Delete shortcut',
    question: 'Delete this shortcut from the robot? Kitchen',
    sent: {
      operation: 'delete',
      id: 32,
      revision: shortcut.revision,
      mapId: floor.id,
      mapRevision: floor.revision,
    },
  },
  'deleting a saved area': {
    state: {},
    open: (view: Frame) => view.getByRole('button', { name: 'Temporary area options: Table' }).click(),
    button: 'Delete area Table',
    question: 'Delete area Table?',
    sent: { action: 'remove', id: zone.id, expected: zone },
  },
} as const;

for (const [place, openSite] of Object.entries(sites))
  for (const [name, action] of Object.entries(actions))
    test(`${name} asks inside the page ${place}, and a refusal sends nothing`, async ({ page }) => {
      const sent = await robot(page, action.state);
      const view = await openSite(page);
      await action.open(view);
      const button = view.getByRole('button', { name: action.button, exact: true });
      await button.click();
      await answerQuestion(view, action.question, 'Cancel');
      await button.click();
      await expect(view.getByRole('dialog', { name: 'Confirm action' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(view.getByRole('dialog', { name: 'Confirm action' })).toHaveCount(0);
      // Escape answers the question only, and leaves a window that it was asked over.
      await button.click();
      expect(sent).toEqual([]);
      await answerQuestion(view, action.question, 'Confirm');
      await expect.poll(() => sent).toEqual([action.sent]);
    });

test('a stop is not sent when another run began while the question was open', async ({ page }) => {
  const sent = await robot(page, { startBlocked: true });
  await page.goto('/');
  const view = page.mainFrame();
  await actions['stopping a shortcut'].open(view);
  await view.getByRole('button', { name: 'Stop and check', exact: true }).click();
  await publish(view, {
    exclusionBusy: true,
    workActive: true,
    sharedRun: { id: 'another', state: 'dispatching', stage: 0, total: 1, controlPaused: false },
  });
  await expect(page.getByText('1/1')).toBeAttached();
  await answerQuestion(view, 'Stop the current cleaning job', 'Confirm');
  await expect(page.getByText('The selected run ended or changed.', { exact: false })).toBeVisible();
  expect(sent).toEqual([]);
});

test('a verified stop is not sent for a run that replaced the one in the question', async ({ page }) => {
  const sent = await robot(page, heldRun('shared-hold'));
  await page.goto('/');
  const view = page.mainFrame();
  await view.getByRole('button', { name: 'Cleaning ended, remove the no-go' }).click();
  await publish(view, heldRun('another'));
  await answerQuestion(view, 'The robot is idle.', 'Confirm');
  await expect(page.getByText('The selected run ended or changed.', { exact: false })).toBeVisible();
  expect(sent).toEqual([]);
});

test('a robot that began to work is not stopped by the answer that its cleaning ended', async ({ page }) => {
  const sent = await robot(page, heldRun('shared-hold'));
  await page.goto('/');
  const view = page.mainFrame();
  await view.getByRole('button', { name: 'Cleaning ended, remove the no-go' }).click();
  await publish(view, { ...heldRun('shared-hold'), phase: 'cleaning', cleaningJob: true, workActive: true });
  await expect(view.getByRole('button', { name: 'Verify Stop and restore map' })).toBeAttached();
  await answerQuestion(view, 'The robot is idle.', 'Confirm');
  await expect(page.getByText('The selected run ended or changed.', { exact: false })).toBeVisible();
  expect(sent).toEqual([]);
});

test('nothing is deleted when the robot became busy while the question was open', async ({ page }) => {
  const sent = await robot(page, {});
  await page.goto('/');
  const view = page.mainFrame();
  await actions['deleting a saved area'].open(view);
  const removeArea = view.getByRole('button', { name: 'Delete area Table' });
  await removeArea.click();
  await publish(view, heldRun('shared-hold'));
  await expect(removeArea).toBeDisabled();
  await answerQuestion(view, 'Delete area Table?', 'Confirm');
  await expect(page.getByText('The map or saved area changed.', { exact: false })).toBeVisible();
  await publish(view, {});
  await actions['deleting a shortcut'].open(view);
  const removeShortcut = view.getByRole('button', { name: 'Delete shortcut' });
  await removeShortcut.click();
  await publish(view, { phase: 'cleaning', workActive: true, cleaningJob: true });
  await expect(removeShortcut).toBeDisabled();
  await answerQuestion(view, 'Delete this shortcut from the robot? Kitchen', 'Confirm');
  await expect(page.getByText('The robot could not accept the save.', { exact: false })).toBeVisible();
  expect(sent).toEqual([]);
});

test('a question leaves with the robot that it was about', async ({ page }) => {
  const sent = await robot(page, { startBlocked: true });
  await page.goto('/');
  const view = page.mainFrame();
  await actions['stopping a shortcut'].open(view);
  await view.getByRole('button', { name: 'Stop and check', exact: true }).click();
  await expect(view.getByRole('dialog', { name: 'Confirm action' })).toBeVisible();
  await publish(view, { device: { ...device, id: 'other-robot' } });
  await expect(view.getByRole('dialog', { name: 'Confirm action' })).toHaveCount(0);
  expect(sent).toEqual([]);
});

test('the account is disconnected only after an agreed question, and a refusal of the gateway is named', async ({
  page,
}) => {
  await robot(page, {});
  let requests = 0;
  await page.route('**/api/v1/logout', route => {
    requests++;
    return route.fulfill({ status: 403, json: { reason: 'homeOnly' } });
  });
  const view = await sites['in the frame of the cloud site'](page);
  await view.getByRole('button', { name: 'Settings', exact: true }).click();
  const logout = view.getByRole('button', { name: 'Disconnect account' });
  await logout.click();
  await answerQuestion(view, 'Disconnect the account', 'Cancel');
  expect(requests).toBe(0);
  await logout.click();
  await answerQuestion(view, 'Disconnect the account', 'Confirm');
  await expect(view.getByText('only on the home computer', { exact: false })).toBeVisible();
  expect(requests).toBe(1);
});

test('a voice pack is installed only after an agreed question', async ({ page }) => {
  const model = 'dreame.vacuum.r2416c';
  await robot(page, { device: { ...device, model } });
  const installed: unknown[] = [];
  const voice = { model, available: true, cooldown: false, current: 'HE', progress: null, catalog: [] };
  await page.route('**/api/v1/devices/test-robot/voice', route => route.fulfill({ json: voice }));
  await page.route('**/api/v1/devices/test-robot/voice/official', route => {
    installed.push(route.request().postDataJSON());
    return route.fulfill({ json: { outcome: 'accepted' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const restore = page.getByRole('button', { name: 'Restore original English' });
  await restore.click();
  await answerQuestion(page, 'Install this pack on the robot?', 'Cancel');
  expect(installed).toEqual([]);
  await restore.click();
  await answerQuestion(page, 'Install this pack on the robot?', 'Confirm');
  await expect.poll(() => installed).toEqual([{ id: 'EN' }]);
});
