import { expect, test } from '@playwright/test';
import { settledBox } from './support/settled';
import { demoMaps } from '../apps/web/src/demo';
import { emptySnapshot } from '../packages/api-contracts';
import type { Bounds, Command, Snapshot } from '../packages/api-contracts';
import { device, mockBridge } from './support/dreame-page';

test('room passes default to one and can cycle through the stored room profiles', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('group', { name: 'עוצמת שאיבה' }).getByRole('button')).toHaveCount(4);
  await page.getByRole('button', { name: 'מרבית', exact: true }).click();
  await expect(page.getByRole('button', { name: 'מרבית', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'חדרים', exact: true }).click();
  const passes = page.locator('.passes-button');
  await expect(page.getByText('מספר סבבים אחיד לכל החדרים שנבחרו.')).toBeVisible();
  for (const expected of [1, 2, 3, 'לפי החדר', 1]) {
    await expect(passes).toHaveAccessibleName(`סבבים · ${typeof expected === 'number' ? '×' + expected : expected}`);
    await passes.click();
  }
});

for (const waterControl of ['numeric', 'preset'] as const) {
  test(`CleanGenius hides manual controls (${waterControl}) and regular mode restores targeted cleaning`, async ({
    page,
  }) => {
    const device = { id: 'genius-robot', name: 'Robot', model: 'fixture', firmware: '1' };
    const floor = { ...demoMaps.main, id: '1', revision: 'a' };
    let snapshot: Snapshot = {
      ...emptySnapshot,
      connection: 'online',
      phase: 'docked',
      device,
      activeMap: floor.id,
      maps: [{ id: floor.id, name: floor.name, revision: floor.revision }],
      mode: 'both',
      modes: ['sweep', 'mop', 'both', 'sweepThenMop'],
      cleanGenius: { level: 'off', mode: 'both' },
      suction: 'standard',
      suctionLevels: ['quiet', 'standard', 'strong', 'turbo'],
      route: 'standard',
      routes: ['standard', 'quick'],
      wetness: waterControl === 'numeric' ? 20 : null,
      water: waterControl === 'preset' ? 'medium' : null,
      waterLevels: waterControl === 'preset' ? ['low', 'medium', 'high'] : undefined,
    };
    const sent: { kind: string; value: string }[] = [];
    await page.addInitScript(() => {
      localStorage.setItem('dreame.mode', 'live');
      window.EventSource = class {
        onmessage?: (event: MessageEvent) => void;
        forward = (event: Event) => this.onmessage?.(event as MessageEvent);
        constructor() {
          window.addEventListener('mock-genius', this.forward);
        }
        close() {
          window.removeEventListener('mock-genius', this.forward);
        }
      } as unknown as typeof EventSource;
    });
    await page.route('**/api/v1/session', route =>
      route.fulfill({ json: { csrf: 'fixture', devices: [device], snapshot } }),
    );
    await page.route('**/api/v1/maps/1?*', route => route.fulfill({ json: { ...floor, deviceId: device.id } }));
    await page.route('**/api/v1/commands', async route => {
      const change = route.request().postDataJSON().command as Command;
      if (change.kind !== 'mode' && change.kind !== 'cleanGenius')
        throw new Error(`Unexpected command: ${change.kind}`);
      sent.push(change);
      snapshot =
        change.kind === 'mode'
          ? { ...snapshot, mode: change.value, cleanGenius: { ...snapshot.cleanGenius, level: 'off' } }
          : { ...snapshot, cleanGenius: { ...snapshot.cleanGenius, level: change.value } };
      await route.fulfill({ json: { id: route.request().postDataJSON().id, status: 'verified' } });
      await page.evaluate(
        value => window.dispatchEvent(new MessageEvent('mock-genius', { data: JSON.stringify(value) })),
        snapshot,
      );
    });
    await page.goto('/');
    const group = page.getByRole('group', { name: 'CleanGenius', exact: true });
    const routine = group.getByRole('button', { name: 'ניקיון שגרתי' });
    const deep = group.getByRole('button', { name: 'ניקיון יסודי' });
    const manual = page.locator('.mode-segments button').filter({ hasText: /^שאיבה ושטיפה$/ });
    const sequence = page.getByLabel('סדר הפעולות ב־CleanGenius');
    const all = page.getByRole('button', { name: 'כל הבית', exact: true });
    const rooms = page.getByRole('button', { name: 'חדרים', exact: true });
    const zone = page.getByRole('button', { name: 'אזור', exact: true });
    const start = page.getByRole('button', { name: 'התחל ניקיון', exact: true });
    const scopeHint = page
      .getByRole('status')
      .and(page.getByText('CleanGenius מיועד לכל הבית. בחרו מצב ניקיון רגיל לניקוי חדרים או אזור.', { exact: true }));
    const manualHint = page
      .getByRole('status')
      .and(
        page.getByText(
          'במצב CleanGenius הגדרות השאיבה, רטיבות המגבים ומסלול השטיפה מנוהלות במצב החכם. לשליטה ידנית בחרו מצב ניקיון רגיל.',
          { exact: true },
        ),
      );
    const wetness = page.getByRole('slider', { name: 'רטיבות מגבים', exact: true });
    const levels = page.locator('.cleaning-levels');
    const suction = page.getByRole('group', { name: 'עוצמת שאיבה', exact: true });
    const water = page.getByRole('group', { name: 'כמות מים', exact: true });
    const routeGroup = page.locator('.route-group');
    const assertManualControls = async () => {
      await expect(levels).toBeVisible();
      await expect(suction.getByRole('button', { name: 'רגילה', exact: true })).toBeEnabled();
      await expect(suction.getByRole('button', { name: 'רגילה', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await expect(routeGroup.getByRole('heading', { name: 'יסודיות מסלול השטיפה' })).toBeVisible();
      await expect(routeGroup.getByRole('button', { name: 'מהירה', exact: true })).toBeEnabled();
      await expect(routeGroup.getByRole('button', { name: 'רגילה', exact: true })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      if (waterControl === 'numeric') {
        await expect(wetness).toBeEnabled();
        await expect(wetness).toHaveValue('20');
        await expect(water).toHaveCount(0);
      } else {
        await expect(wetness).toHaveCount(0);
        await expect(water.getByRole('button', { name: 'בינונית' })).toHaveAttribute('aria-pressed', 'true');
        await expect(water.getByRole('button', { name: 'גבוהה' })).toBeEnabled();
      }
    };
    const assertSmartControls = async () => {
      await expect(levels).toHaveCount(0);
      await expect(suction).toHaveCount(0);
      await expect(wetness).toHaveCount(0);
      await expect(water).toHaveCount(0);
      await expect(routeGroup).toHaveCount(0);
    };
    await expect(manualHint).toHaveCount(0);
    await assertManualControls();
    await rooms.click();
    await expect(group).toHaveCount(0);
    await zone.click();
    await expect(group).toHaveCount(0);
    await all.click();
    await expect(group.getByRole('button')).toHaveCount(2);
    await expect(routine).toHaveAttribute('aria-pressed', 'false');
    await expect(deep).toHaveAttribute('aria-pressed', 'false');
    await expect(manual).toHaveAttribute('aria-pressed', 'true');
    // An unsaved draft must not survive a switch to smart mode.
    if (waterControl === 'numeric') await wetness.fill('25');
    await routine.click();
    await expect(routine).toHaveAttribute('aria-pressed', 'true');
    await expect(manual).toHaveAttribute('aria-pressed', 'false');
    await expect(manualHint).toBeVisible();
    await expect(scopeHint).toHaveCount(0);
    await assertSmartControls();
    await routine.click();
    await deep.click();
    await expect(deep).toHaveAttribute('aria-pressed', 'true');
    await expect(routine).toHaveAttribute('aria-pressed', 'false');
    await expect(sequence).toBeVisible();
    await expect(start).toBeEnabled();
    await assertSmartControls();
    await zone.click();
    await expect(group).toHaveCount(0);
    await expect(sequence).toHaveCount(0);
    await expect(scopeHint).toBeVisible();
    await expect(manualHint).toBeVisible();
    await assertSmartControls();
    await all.click();
    await expect(deep).toHaveAttribute('aria-pressed', 'true');
    await expect(sequence).toBeVisible();
    await expect(scopeHint).toHaveCount(0);
    await expect(manualHint).toBeVisible();
    await rooms.click();
    await expect(group).toHaveCount(0);
    await expect(sequence).toHaveCount(0);
    await page.locator('[data-room-shape="1"]').click();
    await expect(start).toBeDisabled();
    await expect(scopeHint).toBeVisible();
    await expect(manualHint).toBeVisible();
    await assertSmartControls();
    await manual.click();
    await expect(manual).toHaveAttribute('aria-pressed', 'true');
    await expect(start).toBeEnabled();
    await expect(scopeHint).toHaveCount(0);
    await expect(manualHint).toHaveCount(0);
    await assertManualControls();
    await all.click();
    await expect(deep).toHaveAttribute('aria-pressed', 'false');
    // Simulate opening the app when the robot is already in smart mode.
    snapshot = { ...snapshot, cleanGenius: { level: 'deep', mode: 'both' } };
    await page.reload();
    await expect(deep).toHaveAttribute('aria-pressed', 'true');
    await expect(sequence).toBeVisible();
    await assertSmartControls();
    expect(sent).toEqual([
      { kind: 'cleanGenius', value: 'routine' },
      { kind: 'cleanGenius', value: 'deep' },
      { kind: 'mode', value: 'both', thoroughRoute: true },
    ]);
  });
}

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
  map.rooms[0] = { ...map.rooms[0]!, name: 'Renamed living area' };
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
    const box = await settledBox(page.locator('.map-canvas'));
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
      const [x, y, w, h] = ['x', 'y', 'width', 'height'].map(attr => Number(rect.getAttribute(attr))) as Bounds;
      return [x, y, x + w, y + h];
    }),
  );
  await page.getByRole('button', { name: 'Start cleaning', exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  const command = sent[0] as { kind: string; mapId: string; revision: string; passes: number; zones: number[][] };
  expect(command).toMatchObject({ kind: 'zone', mapId: '1', revision: 'r1', passes: 1 });
  expect(command.zones).toHaveLength(2);
  command.zones.forEach((zone, i) => zone.forEach((value, j) => expect(value).toBeCloseTo(bounds[i]![j]!, 7)));
});

test('room groups that this browser kept for each map revision are brought in once', async ({ page }) => {
  await page.addInitScript(() => {
    const group = (name: string, rooms: unknown) => JSON.stringify([{ name, rooms, passes: 2 }]);
    localStorage.setItem('dreame.shortcuts.demo.main.undefined', group('סלון ישן', [1]));
    localStorage.setItem('dreame.shortcuts.demo.main.earlier', group('מפה קודמת', [1]));
    localStorage.setItem('dreame.shortcuts.demo.main.broken', group('לא תקין', 'rooms'));
  });
  const open = async () => {
    await page.goto('/');
    await page.getByRole('button', { name: 'חדרים', exact: true }).click();
    await page.getByRole('button', { name: 'קבוצות שמורות' }).click();
  };
  await open();
  const groups = page.locator('.shortcut-list > li');
  await expect(groups).toHaveCount(2);
  await expect(groups.getByRole('button', { name: 'סלון ישן', exact: true })).toBeEnabled();
  // Its rooms belong to a map that may have been divided since, so it must be chosen again.
  await expect(groups.getByRole('button', { name: 'מפה קודמת', exact: true })).toBeDisabled();
  await page
    .getByRole('button', { name: /מפה קודמת/ })
    .last()
    .click();
  await expect(groups).toHaveCount(1);
  await open();
  await expect(groups).toHaveCount(1);
});
