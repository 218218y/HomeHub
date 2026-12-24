import { expect, test } from '@playwright/test';
import releaseManifest from '../package.json' with { type: 'json' };
import { emptySnapshot } from '../packages/api-contracts';
import type { Snapshot } from '../packages/api-contracts';
import { device, expandRobotSettings, mockBridge } from './support/dreame-page';

test('Hebrew settings search and compact groups fit small screens in both themes', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 600 });
  await page.goto('/');
  await page.getByRole('button', { name: 'הגדרות', exact: true }).click();
  const panel = page.getByRole('region', { name: 'הגדרות השואב', exact: true });
  const search = panel.getByRole('textbox', { name: 'חיפוש בהגדרות השואב' });
  const washing = panel.getByRole('button', { name: 'תחנה · שטיפת מגבים', exact: true });
  await search.fill('שְׁטִיפַת מַגָּבִים');
  await expect(washing).toHaveAttribute('aria-expanded', 'true');
  await expect(panel.getByRole('switch', { name: 'שטיפת מגבים במהלך ניקיון' })).toBeVisible();
  await search.press('Escape');
  await panel.getByRole('button', { name: 'פתיחת הכל', exact: true }).click();
  for (const viewport of [
    { width: 1024, height: 600 },
    { width: 390, height: 844 },
    { width: 320, height: 700 },
  ]) {
    await page.setViewportSize(viewport);
    for (const theme of ['light', 'dark']) {
      const root = page.locator('html');
      if ((await root.getAttribute('data-theme')) !== theme) await page.locator('.dreame-theme-toggle:visible').click();
      await expect(root).toHaveAttribute('data-theme', theme);
      await expect(root).toHaveAttribute('dir', 'rtl');
      await expect.poll(() => panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
  }
});

test('robot settings fit the desktop and persist in the demo', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 600 });
  await page.goto('/');
  const fits = () => page.evaluate(() => document.documentElement.scrollHeight <= innerHeight);
  expect(await fits()).toBe(true);
  await page.getByRole('button', { name: 'הגדרות', exact: true }).click();
  await page.getByRole('button', { name: 'פתיחת הכל', exact: true }).click();
  expect(await fits()).toBe(true);
  const workspace = page.locator('.content[data-page="settings"]');
  expect(await workspace.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  const childLock = page.getByRole('switch', { name: 'נעילת ילדים' });
  await expect(childLock).toHaveAttribute('aria-checked', 'false');
  await childLock.click();
  await expect(childLock).toHaveAttribute('aria-checked', 'true');
  const volume = page.getByRole('slider', { name: /עוצמת קול/ });
  const saveVolume = page.getByRole('button', { name: 'שמירה', exact: true });
  await expect(volume).toHaveValue('55');
  await expect(saveVolume).toBeDisabled();
  const track = (await volume.boundingBox())!;
  await page.mouse.move(track.x + track.width * 0.28, track.y + track.height / 2);
  await page.mouse.down();
  await expect(saveVolume).toBeEnabled();
  expect(await volume.boundingBox()).toEqual(track);
  await page.mouse.move(track.x + track.width * 0.78, track.y + track.height / 2);
  await page.mouse.up();
  expect(await volume.boundingBox()).toEqual(track);
  expect(Number(await volume.inputValue())).toBeGreaterThan(72);
  expect(Number(await volume.inputValue())).toBeLessThan(85);
  await volume.press('End');
  await saveVolume.click();
  await expect(saveVolume).toBeDisabled();
  await page.getByRole('button', { name: 'לוח שליטה' }).click();
  await page.getByRole('button', { name: 'הגדרות', exact: true }).click();
  await page.getByRole('button', { name: 'פתיחת הכל', exact: true }).click();
  await expect(volume).toHaveValue('100');
  await expect(childLock).toHaveAttribute('aria-checked', 'true');
  // The last robot setting must remain reachable without scrolling the document.
  const wash = workspace.getByRole('switch', { name: 'שטיפת מגבים במהלך ניקיון' });
  await wash.focus();
  await expect(wash).toBeInViewport({ ratio: 1 });
  await expect(page.locator('.sidebar')).toBeInViewport({ ratio: 1 });
  expect(await fits()).toBe(true);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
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
