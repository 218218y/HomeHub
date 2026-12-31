import { expect, test } from '@playwright/test';
import { settledBox } from './support/settled';
import { demoMaps } from '../apps/web/src/demo';
import { emptySnapshot, type Room, type Snapshot } from '../packages/api-contracts';

test('map edits preview, confirm and update names and restrictions in the demo', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'עריכת מפה' }).click();
  await page.getByLabel('בחרו חדר').selectOption('1');
  await page.getByLabel('שם חדש לחדר').fill('סלון מרכזי');
  await page.getByRole('button', { name: 'שמירת שינוי', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('סלון מרכזי')).toBeVisible();
  await dialog.getByRole('button', { name: 'ביטול', exact: true }).click();
  await expect(page.locator('.room-label').getByText('סלון מרכזי')).toHaveCount(0);
  await page.getByRole('button', { name: 'שמירת שינוי', exact: true }).click();
  await dialog.getByRole('button', { name: 'שמירת שינוי', exact: true }).click();
  await expect(page.locator('.room-label').getByText('סלון מרכזי')).toBeVisible();

  await page.getByRole('button', { name: 'עריכת מפה' }).click();
  await page.getByRole('button', { name: 'אזור ללא שטיפה', exact: true }).click();
  await page.getByRole('button', { name: 'סיבוב ימינה' }).click();
  const box = await settledBox(page.locator('.map-canvas'));
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.4);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.58, box.y + box.height * 0.58, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator('.zone-edit-draft')).toBeVisible();
  await page.getByRole('button', { name: 'שמירת שינוי', exact: true }).click();
  await dialog.getByRole('button', { name: 'שמירת שינוי', exact: true }).click();
  await expect(page.locator('.zone-edit-draft')).toHaveCount(0);
  await expect(page.locator('.map-canvas .no-mop')).toBeVisible();
  await page.getByRole('button', { name: 'עריכת מפה' }).click();
  await page.getByRole('button', { name: 'מחיקת הגבלה' }).click();
  await page.getByLabel('בחירת הגבלה למחיקה').selectOption({ label: 'אזור ללא שטיפה · 1' });
  await expect(page.locator('.map-canvas .zone-draft')).toBeVisible();
  await page.getByRole('button', { name: 'שמירת שינוי', exact: true }).click();
  await dialog.getByRole('button', { name: 'שמירת שינוי', exact: true }).click();
  await expect(page.locator('.map-canvas .no-mop')).toHaveCount(0);
});

test('live room profiles and topology edits preserve device and map identity', async ({ page }) => {
  const device = { id: 'profile-robot', name: 'Robot', model: 'fixture', firmware: '1' };
  const floor = {
    ...demoMaps.main,
    id: '1',
    revision: 'floor-revision',
    gridSize: 10,
    rooms: demoMaps.main.rooms.map((room, index) => ({
      ...room,
      neighbours: index === 0 ? [demoMaps.main.rooms[1]!.id] : index === 1 ? [demoMaps.main.rooms[0]!.id] : [],
    })),
  };
  const [a, b] = floor.rooms as [Room, Room, ...Room[]];
  let profileReads = 0;
  const commands: { command: Record<string, unknown> }[] = [];
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      close() {}
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'fixture',
        devices: [device],
        snapshot: {
          ...emptySnapshot,
          connection: 'online',
          phase: 'docked',
          device,
          activeMap: floor.id,
          maps: [{ id: floor.id, revision: floor.revision, name: floor.name }],
          cleanGenius: { level: 'off', mode: 'both' },
        },
      },
    }),
  );
  await page.route('**/api/v1/maps/1?*', route => route.fulfill({ json: { ...floor, deviceId: device.id } }));
  await page.route('**/api/v1/maps/1/profiles?*', route => {
    expect(new URL(route.request().url()).searchParams.get('deviceId')).toBe(device.id);
    profileReads++;
    return route.fulfill({
      json: {
        profileRevision: 'settings-1',
        waterMin: 1,
        waterMax: 32,
        profiles: [{ roomId: a.id, suction: 1, water: 18, passes: 1, route: 1, routes: [1, 4] }],
      },
    });
  });
  await page.route('**/api/v1/commands', route => {
    commands.push(route.request().postDataJSON());
    return route.fulfill({ json: { id: route.request().postDataJSON().id, status: 'verified' } });
  });
  await page.goto('/');
  await page
    .getByRole('group', { name: 'CleanGenius', exact: true })
    .getByRole('button', { name: 'ניקיון שגרתי' })
    .click();
  await expect.poll(() => commands[0]?.command).toEqual({ kind: 'cleanGenius', value: 'routine' });
  await page.getByRole('button', { name: 'חדרים', exact: true }).click();
  const originalViewport = page.viewportSize()!;
  const profileButton = page.getByRole('button', { name: 'פרופילי חדרים', exact: true });
  const groupButton = page.getByRole('button', { name: 'קבוצות שמורות', exact: true });
  for (const width of [originalViewport.width, 360]) {
    await page.setViewportSize({ width, height: originalViewport.height });
    await expect(profileButton).toBeVisible();
    await expect(groupButton).toBeVisible();
    const profile = (await profileButton.boundingBox())!;
    const group = (await groupButton.boundingBox())!;
    expect(profile.y).toBeCloseTo(group.y, 0);
    expect(group.x + group.width).toBeLessThan(profile.x);
  }
  await page.setViewportSize(originalViewport);
  await profileButton.click();
  const profiles = page.getByRole('dialog', { name: 'פרופילי חדרים' });
  await profiles.getByLabel('רטיבות מגבים').fill('23');
  await profiles.getByLabel('סבבים').selectOption('3');
  await profiles.getByLabel('יסודיות מסלול השטיפה').selectOption('4');
  await profiles.getByRole('button', { name: 'שמירת שינוי' }).click();
  await expect.poll(() => profileReads).toBe(2);
  expect(commands[1]).toMatchObject({
    deviceId: device.id,
    command: {
      kind: 'editMap',
      mapId: floor.id,
      revision: floor.revision,
      edit: {
        kind: 'roomProfile',
        roomId: a.id,
        profileRevision: 'settings-1',
        values: { suction: 1, water: 23, passes: 3, route: 4 },
      },
    },
  });
  await profiles.getByRole('button', { name: 'סגירה' }).click();
  await page.getByRole('button', { name: 'עריכת מפה' }).click();
  await page.getByRole('button', { name: 'איחוד חדרים' }).click();
  await page.getByLabel('בחרו חדר', { exact: true }).selectOption(String(a.id));
  const other = page.getByLabel('בחירת חדר צמוד');
  await expect(other.locator('option')).toHaveCount(2);
  await other.selectOption(String(b.id));
  await page.getByRole('button', { name: 'שמירת שינוי', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'שמירת שינוי', exact: true }).click();
  await expect.poll(() => commands[2]?.command.edit).toEqual({ kind: 'mergeRooms', roomId: a.id, otherRoomId: b.id });
  await page.getByRole('button', { name: 'עריכת מפה' }).click();
  await page.getByRole('button', { name: 'חלוקת חדר' }).click();
  await page.getByLabel('בחרו חדר', { exact: true }).selectOption(String(a.id));
  const box = await settledBox(page.locator('.map-canvas'));
  await page.mouse.move(box.x + box.width * 0.43, box.y + box.height * 0.35);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.43, box.y + box.height * 0.62, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator('.wall-draft')).toHaveCount(1);
  await page.getByRole('button', { name: 'שמירת שינוי', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'שמירת שינוי', exact: true }).click();
  await expect
    .poll(() => commands[3]?.command.edit)
    .toMatchObject({
      kind: 'splitRoom',
      roomId: a.id,
      points: [expect.any(Number), expect.any(Number), expect.any(Number), expect.any(Number)],
    });
});

test('furniture can be placed, rotated, dragged, resized and removed only on confirmation', async ({ page }) => {
  await page.goto('/');
  const open = async () => {
    await page.getByRole('button', { name: 'עריכת מפה' }).click();
    await page.getByRole('button', { name: 'עריכת רהיטים', exact: true }).click();
  };
  const save = async () => {
    await page.getByRole('button', { name: 'שמירת שינוי', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'שמירת שינוי', exact: true }).click();
    await expect(page.locator('.furniture-fields')).toHaveCount(0);
  };
  const symbol = page.locator('.map-canvas [data-symbol="toilet"]');
  // The symbol is only a drawing. The map under it takes the press.
  const press = async () => {
    const box = await settledBox(symbol);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  };
  await open();
  await page.getByRole('button', { name: 'אסלה', exact: true }).click();
  const box = await settledBox(page.locator('.map-canvas'));
  await page.mouse.click(box.x + box.width * 0.47, box.y + box.height * 0.52);
  await expect(symbol).toHaveCount(1);
  await page.getByRole('button', { name: 'סיבוב ב־90 מעלות' }).click();
  await expect(page.getByLabel('רוחב בס״מ')).toHaveValue('70');
  await page.getByLabel('עומק בס״מ').fill('50');
  await save();
  await open();
  await press();
  const body = page.locator('[data-area-body^="furniture-"]');
  await expect(body).toHaveCount(1);
  const p = await settledBox(body);
  await page.mouse.move(p.x + p.width / 2, p.y + p.height / 2);
  await page.mouse.down();
  await page.mouse.move(p.x + p.width / 2 + 35, p.y + p.height / 2 + 8, { steps: 4 });
  await page.mouse.up();
  expect((await settledBox(body)).x).toBeGreaterThan(p.x + 25);
  await save();
  await open();
  await press();
  await page.locator('.furniture-remove').click();
  await expect(symbol).toHaveCount(0);
  await page.getByRole('button', { name: 'איפוס העריכה' }).click();
  await expect(symbol).toHaveCount(1);
  await press();
  await page.locator('.furniture-remove').click();
  await save();
  await expect(symbol).toHaveCount(0);
});

for (const [width, height] of [
  [1440, 930],
  [1024, 768],
  [390, 844],
] as const)
  test(`the map stays in its place while furniture is placed, chosen and removed at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto('/');
    await page.getByRole('button', { name: 'עריכת מפה' }).click();
    await page.getByRole('button', { name: 'עריכת רהיטים', exact: true }).click();
    const stage = page.locator('.map-stage');
    // In the page, not in the window: the page itself may scroll.
    const place = async () => {
      const box = await settledBox(stage);
      return [box.width, box.height, Math.round(box.y + (await page.evaluate(() => scrollY)))];
    };
    const free = await place();
    await page.getByRole('button', { name: 'אסלה', exact: true }).click();
    expect(await place()).toEqual(free);
    await stage.scrollIntoViewIfNeeded();
    const box = await settledBox(page.locator('.map-canvas'));
    await page.mouse.click(box.x + box.width * 0.47, box.y + box.height * 0.4);
    await expect(page.locator('.furniture-remove')).toBeVisible();
    await expect(page.locator('.furniture-catalog')).toBeHidden();
    expect(await place()).toEqual(free);
    await page.getByLabel('רוחב בס״מ').fill('5');
    expect(await place()).toEqual(free);
    await page.locator('.furniture-remove').click();
    await expect(page.locator('.furniture-catalog')).toBeVisible();
    expect(await place()).toEqual(free);
  });

test('a verified manual hold exposes only furniture and binds the save to that hold', async ({ page }) => {
  const device = { id: 'robot', name: 'Robot', model: 'fixture', firmware: '1' };
  const floor = {
    ...demoMaps.main,
    bounds: [0, 0, 6630, 5700],
    gridSize: 50,
    noGo: [[250, 250, 750, 750]],
    id: '1',
    revision: 'held-map',
    furnitureRevision: 'layer',
    deviceId: device.id,
  };
  const run = 'de24135c-f78a-4b2e-b365-205be659646a';
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      onmessage?: (event: MessageEvent) => void;
      forward = (event: Event) => this.onmessage?.(event as MessageEvent);
      constructor() {
        window.addEventListener('mock-hold', this.forward);
      }
      close() {
        window.removeEventListener('mock-hold', this.forward);
      }
    } as unknown as typeof EventSource;
  });
  const snapshot = (change: Partial<Snapshot> = {}): Snapshot => ({
    ...emptySnapshot,
    connection: 'online',
    phase: 'docked',
    device,
    activeMap: floor.id,
    maps: [{ id: floor.id, revision: floor.revision, name: floor.name }],
    coordinationArmed: true,
    coordinationUpdatedAt: Date.now(),
    exclusionBusy: true,
    sharedRun: {
      id: run,
      state: 'review',
      stage: 0,
      total: 1,
      controlPaused: false,
      mapHold: 'held',
      mapHeld: true,
      nativeHoldControl: true,
    },
    ...change,
  });
  const publish = (value: Snapshot) =>
    page.evaluate(next => window.dispatchEvent(new MessageEvent('mock-hold', { data: JSON.stringify(next) })), value);
  await page.route('**/api/v1/session', route =>
    route.fulfill({ json: { csrf: 'fixture', devices: [device], snapshot: snapshot() } }),
  );
  await page.route('**/api/v1/maps/1?*', route => route.fulfill({ json: floor }));
  await page.route('**/api/v1/commands', route =>
    route.fulfill({ json: { id: route.request().postDataJSON().id, status: 'verified' } }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'עריכת מפה' }).click();
  await expect(page.locator('.map-editor .segments').first().getByRole('button')).toHaveCount(1);
  await expect(page.getByText(/האזור הזמני נשאר פעיל/)).toBeVisible();
  await page.getByRole('button', { name: 'אסלה', exact: true }).click();
  const box = await settledBox(page.locator('.map-canvas'));
  await page.mouse.click(box.x + box.width * 0.47, box.y + box.height * 0.52);
  // A late report closes saving for a moment. The draft waits for it and is not lost.
  const save = page.getByRole('button', { name: 'שמירת שינוי', exact: true });
  await expect(save).toBeEnabled();
  await publish(snapshot({ coordinationUnknown: true }));
  await expect(save).toBeDisabled();
  await expect(page.getByLabel('רוחב בס״מ')).toBeVisible();
  await publish(snapshot());
  await expect(save).toBeEnabled();
  await save.click();
  const sent = page.waitForRequest('**/api/v1/commands');
  await page.getByRole('dialog').getByRole('button', { name: 'שמירת שינוי', exact: true }).click();
  expect((await sent).postDataJSON()).toMatchObject({
    expectedHold: run,
    command: {
      kind: 'editMap',
      mapId: '1',
      revision: 'held-map',
      edit: { kind: 'furniture', furnitureRevision: 'layer' },
    },
  });
});
