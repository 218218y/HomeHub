import { expect, test } from '@playwright/test';
import { settledBox } from './support/settled';
import { demoMaps } from '../apps/web/src/demo';
import { emptySnapshot } from '../packages/api-contracts';
import { mapTransform, orderedBounds } from '../packages/map-renderer/transform';
import type { Bounds, Point } from '../packages/api-contracts';
import { device, mockBridge } from './support/dreame-page';

test('saved L20 furniture keeps the reported axes, turns with the floor and can be hidden across reload', async ({
  page,
}) => {
  await mockBridge(page, { activeMap: '1', maps: [{ id: '1', name: 'Main', revision: 'a' }] });
  await page.route('**/api/v1/maps/1?*', route =>
    route.fulfill({
      json: {
        ...demoMaps.main,
        deviceId: device.id,
        id: '1',
        revision: 'a',
        rotation: 0,
        furnitureItems: [
          { kind: 6, center: [180, 240], width: 80, height: 150, angle: 90 },
          { kind: 1, center: [550, 120], width: 200, height: 100, angle: 270 },
          { kind: 3, center: [550, 320], width: 70, height: 80, angle: 0 },
          { kind: 7, center: [220, 450], width: 50, height: 40, angle: 180 },
        ],
      },
    }),
  );
  await page.goto('/');
  const layer = page.locator('.map-canvas .map-furniture');
  const button = page.getByRole('button', { name: 'Furniture', exact: true });
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  const ratio = (type: number) =>
    layer.locator(`[data-furniture="${type}"]`).evaluate(node => {
      const { width, height } = node.getBoundingClientRect();
      return width / height;
    });
  expect(await ratio(6)).toBeCloseTo(80 / 150, 1);
  expect(await ratio(1)).toBeCloseTo(2, 1);
  await page.getByRole('button', { name: 'Rotate clockwise' }).click();
  await expect.poll(() => ratio(6)).toBeCloseTo(150 / 80, 1);
  expect(await ratio(1)).toBeCloseTo(0.5, 1);
  await button.click();
  await expect(layer).toHaveCount(0);
  await page.reload();
  await expect(button).toHaveAttribute('aria-pressed', 'false');
  await expect(layer).toHaveCount(0);
  await button.click();
  await expect(layer.locator('[data-furniture]')).toHaveCount(4);
});

test('map transforms round-trip through each rotation, resize, zoom and pan', () => {
  const bounds: Bounds = [-6500, -10104, 3094, 8412];
  const a: Point = [-2350, -3981],
    b: Point = [1428, 2110];
  for (const angle of [0, 90, 180, 270]) {
    for (const size of [
      [921, 504],
      [380, 325],
    ] as Point[]) {
      const tx = mapTransform(bounds, angle, size, 1.67, [53, -27]);
      const [pa, pb] = [a, b].map(p => tx.screenToWorld(tx.worldToScreen(p)));
      [pa, pb].flat().forEach((v, index) => expect(v).toBeCloseTo([a, b].flat()[index]!, 7));
      orderedBounds(pa!, pb!).forEach((v, index) => expect(v).toBeCloseTo(orderedBounds(a, b)[index]!, 7));
    }
  }
});

test('compact drive fit increases the map scale without clipping or changing world coordinates', () => {
  const bounds: Bounds = [-6500, -10104, 3094, 8412];
  for (const angle of [0, 90, 180, 270]) {
    for (const size of [
      [1366, 650],
      [340, 480],
    ] as Point[]) {
      const normal = mapTransform(bounds, angle, size, 1, [0, 0]);
      const drive = mapTransform(bounds, angle, size, 1, [0, 0], true);
      expect(drive.scale).toBeGreaterThan(normal.scale);
      for (const point of [
        [bounds[0], bounds[1]],
        [bounds[2], bounds[3]],
      ] as Point[]) {
        const screen = drive.worldToScreen(point);
        expect(screen[0]).toBeGreaterThanOrEqual(0);
        expect(screen[0]).toBeLessThanOrEqual(size[0]);
        expect(screen[1]).toBeGreaterThanOrEqual(0);
        expect(screen[1]).toBeLessThanOrEqual(size[1]);
        drive.screenToWorld(screen).forEach((v, i) => expect(v).toBeCloseTo(point[i]!, 7));
      }
    }
  }
});

test('floor rotations survive reload independently and room selection follows the shape', async ({ page }) => {
  await page.goto('/');
  const rotate = page.getByRole('button', { name: 'סיבוב ימינה' });
  const orientation = page.locator('.orientation b');
  await rotate.click();
  await expect(orientation).toHaveText('90°');
  await page.getByLabel('קומה ראשית').selectOption('upper');
  await expect(orientation).toHaveText('0°');
  await page.getByRole('button', { name: 'סיבוב שמאלה' }).click();
  await expect(orientation).toHaveText('270°');
  await page.reload();
  await expect(orientation).toHaveText('90°');
  await page.getByRole('button', { name: 'חדרים', exact: true }).click();
  await expect(page.locator('.controls .room-choices')).toHaveCount(0);
  await page.locator('[data-room-shape="1"]').click();
  const room = page.getByRole('button', { name: 'סלון', exact: true });
  await expect(room).toHaveAttribute('aria-pressed', 'true');
  await expect(room).toHaveAttribute('data-selected', 'true');
  await expect(room).toHaveCSS('fill', 'rgb(175, 207, 242)');
  await room.press('Space');
  await expect(room).toHaveAttribute('aria-pressed', 'false');
  await room.press('Enter');
  await expect(room).toHaveAttribute('aria-pressed', 'true');
  await page.getByLabel('קומה ראשית').selectOption('upper');
  await expect(orientation).toHaveText('270°');
  await expect(page.getByRole('button', { name: 'התחל ניקיון' })).toBeDisabled();
});

test('a rotation saved before the full map view is kept until a view is saved', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('dreame.rotation.demo.main', '90');
  });
  await page.goto('/');
  const orientation = page.locator('.orientation b');
  await expect(orientation).toHaveText('90°');
  await page.getByRole('button', { name: 'סיבוב ימינה' }).click();
  await expect(orientation).toHaveText('180°');
  await page.reload();
  await expect(orientation).toHaveText('180°');
});

test('active rooms keep their colors while other rooms turn gray, with typed cleaning paths', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'חדרים', exact: true }).click();
  await page.getByRole('button', { name: 'סלון', exact: true }).click();
  await page.getByRole('button', { name: 'פינת אוכל', exact: true }).click();
  await page.getByRole('button', { name: 'התחל ניקיון', exact: true }).click();
  await expect(page.locator('[data-room-shape="1"]')).toHaveAttribute('data-room-state', 'active');
  await expect(page.locator('[data-room-shape="3"]')).toHaveAttribute('data-room-state', 'active');
  await expect(page.locator('[data-room-shape="2"]')).toHaveCSS('fill', 'rgb(221, 223, 228)');
  await expect(page.locator('.sweep-coverage')).toBeVisible();
  await expect(page.locator('.mop-coverage')).toBeVisible();
  await page.getByRole('button', { name: 'כל הבית', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'השאר את הפעולה הקיימת' }).click();
  await expect(page.locator('[data-room-shape="1"]')).toHaveAttribute('data-room-state', 'active');
  await expect(page.locator('.room-label', { hasText: 'פינת אוכל' })).toContainText('2');
  await page.getByRole('button', { name: 'עצירה וביטול', exact: true }).click();
  await expect(page.locator('[data-room-state="muted"]')).toHaveCount(0);
});

test('a robot that keeps no order for its rooms shows only which rooms were chosen', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('combobox', { name: 'קומה' }).selectOption('upper');
  await page.getByRole('button', { name: 'חדרים', exact: true }).click();
  await page.getByRole('button', { name: 'חדר שינה', exact: true }).click();
  await page.getByRole('button', { name: 'חדר רחצה', exact: true }).click();
  const marks = page.locator('.chosen-room');
  await expect(marks).toHaveCount(2);
  await expect(marks.locator('svg')).toHaveCount(2);
  await expect(marks.locator('text')).toHaveCount(0);
});

test('area can be drawn on rotated map and the display resets independently', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'אזור', exact: true }).click();
  await page.getByRole('button', { name: 'סיבוב ימינה' }).click();
  await page.getByRole('button', { name: 'התקרבות' }).click();
  const box = await settledBox(page.locator('.map-canvas'));
  await page.mouse.move(box.x + box.width * 0.41, box.y + box.height * 0.4);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.62, box.y + box.height * 0.61, { steps: 6 });
  await page.mouse.up();
  await expect(page.locator('.zone-draft')).toBeVisible();
  await expect(page.getByRole('button', { name: 'התחל ניקיון' })).toBeEnabled();
  const width = await page.locator('.zone-draft').getAttribute('width');
  await page.getByRole('button', { name: 'איפוס תצוגה' }).click();
  await expect(page.locator('.orientation b')).toHaveText('0°');
  await expect(page.locator('.zone-draft')).toHaveAttribute('width', width!);
  await page.getByRole('button', { name: 'ניקוי בחירה' }).click();
  await expect(page.getByRole('button', { name: 'התחל ניקיון' })).toBeDisabled();
});

test('zone selection keeps earlier rectangles, removes any one and clears on floor change', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'אזור', exact: true }).click();
  const canvas = page.locator('.map-canvas');
  const zones = page.locator('.selected-zone');
  async function draw(x: number, y: number) {
    const box = (await canvas.boundingBox())!;
    await page.mouse.move(box.x + box.width * x, box.y + box.height * y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * (x + 0.12), box.y + box.height * (y + 0.12), { steps: 5 });
    await page.mouse.up();
  }
  await draw(0.35, 0.35);
  await expect(zones).toHaveCount(1);
  const first = await zones.first().getAttribute('x');
  await draw(0.55, 0.35);
  await expect(zones).toHaveCount(2);
  await expect(zones.first()).toHaveAttribute('x', first!);
  const second = await zones.nth(1).getAttribute('x');
  await page.getByRole('button', { name: 'הסרת אזור 1', exact: true }).click();
  await expect(zones).toHaveCount(1);
  await expect(zones.first()).toHaveAttribute('x', second!);
  await expect(page.locator('.zone-number')).toHaveText('1');
  await draw(0.37, 0.55);
  await expect(zones).toHaveCount(2);
  await page.getByRole('button', { name: 'ניקוי בחירה', exact: true }).click();
  await expect(zones).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'התחל ניקיון' })).toBeDisabled();
  await draw(0.35, 0.35);
  await expect(zones).toHaveCount(1);
  await page.locator('.floor-picker select').selectOption('upper');
  await expect(zones).toHaveCount(0);
});

test('selected cleaning areas can be moved, resized and deleted on the map', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'אזור', exact: true }).click();
  const canvas = page.locator('.map-canvas');
  const box = (await canvas.boundingBox())!;
  async function draw(x: number, y: number) {
    await page.mouse.move(box.x + box.width * x, box.y + box.height * y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * (x + 0.13), box.y + box.height * (y + 0.15), { steps: 5 });
    await page.mouse.up();
  }
  await draw(0.34, 0.34);
  await draw(0.58, 0.34);
  const zones = canvas.locator('.selected-zone');
  await expect(zones).toHaveCount(2);
  await expect(canvas.locator('[data-area-delete]')).toHaveCount(2);
  const first = canvas.locator('[data-area-body="zone-0"]');
  const secondBefore = await zones
    .nth(1)
    .evaluate(node => ['x', 'y', 'width', 'height'].map(key => node.getAttribute(key)));
  const start = (await first.boundingBox())!;
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + start.width / 2 + 12, start.y + start.height / 2 + 12, { steps: 5 });
  await page.mouse.up();
  await expect(first).toHaveAttribute('aria-pressed', 'true');
  const moved = (await first.boundingBox())!;
  expect(moved.x).toBeGreaterThan(start.x);
  expect(moved.y).toBeGreaterThan(start.y);
  expect(moved.width).toBeCloseTo(start.width, 1);
  expect(moved.height).toBeCloseTo(start.height, 1);
  await expect(canvas.locator('[data-resize-edge]')).toHaveCount(4);
  await page.getByRole('button', { name: 'סיבוב ימינה' }).click();
  await expect(page.locator('.orientation b')).toHaveText('90°');
  // The overlay polygon is already in SVG screen coordinates. Unlike a
  // Playwright viewport bounding box, getBBox is independent of page scroll
  // when focus moves from the toolbar to the keyboard-accessible SVG control.
  const screenRect = () =>
    first.locator('polygon').evaluate(node => {
      const { x, y, width, height } = (node as SVGPolygonElement).getBBox();
      return { x, y, width, height };
    });
  const worldRect = () =>
    zones.first().evaluate(node => ['x', 'y', 'width', 'height'].map(key => Number(node.getAttribute(key))));
  // Geometry from pointer drawing may have fractional world coordinates.
  // Keep the assertion precise without depending on floating-point subtraction.
  const expectWorldRect = async (expected: number[]) => {
    await expect
      .poll(async () => Math.max(...(await worldRect()).map((value, i) => Math.abs(value - expected[i]!))))
      .toBeLessThan(1e-6);
  };
  const grid = demoMaps.main.gridSize!;
  await first.focus();
  await expect(first).toBeFocused();
  const beforeKey = await screenRect();
  const [x, y, width, height] = (await worldRect()) as Bounds;
  await page.keyboard.press('ArrowLeft');
  // At 90 degrees screen-left is negative world Y; exactly one grid step.
  await expectWorldRect([x, y - grid, width, height]);
  const afterKey = await screenRect();
  expect(afterKey.x).toBeLessThan(beforeKey.x);
  expect(afterKey.y).toBeCloseTo(beforeKey.y, 1);
  expect(afterKey.width).toBeCloseTo(beforeKey.width, 1);
  expect(afterKey.height).toBeCloseTo(beforeKey.height, 1);
  const handle = canvas.getByRole('button', { name: 'שינוי הקצה הימני', exact: true });
  await handle.focus();
  await expect(handle).toBeFocused();
  await page.keyboard.press('ArrowRight');
  // Resizing rounds the moved edge to the nearest whole world unit.
  const rightEdge = Math.round(y + height);
  await expectWorldRect([x, y - grid, width, rightEdge - (y - grid)]);
  const expanded = await screenRect();
  expect(expanded.width).toBeGreaterThan(afterKey.width);
  expect(expanded.x).toBeCloseTo(afterKey.x, 1);
  expect(expanded.y).toBeCloseTo(afterKey.y, 1);
  expect(expanded.height).toBeCloseTo(afterKey.height, 1);
  const handleBox = (await handle.boundingBox())!;
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(handleBox.x + handleBox.width / 2 - 8, handleBox.y + handleBox.height / 2, { steps: 4 });
  await page.mouse.up();
  expect((await screenRect()).width).toBeLessThan(expanded.width);
  expect(await zones.nth(1).evaluate(node => ['x', 'y', 'width', 'height'].map(key => node.getAttribute(key)))).toEqual(
    secondBefore,
  );
  await canvas.locator('[data-area-delete="zone-0"]').click();
  await expect(zones).toHaveCount(1);
  expect(
    await zones.first().evaluate(node => ['x', 'y', 'width', 'height'].map(key => node.getAttribute(key))),
  ).toEqual(secondBefore);
  await canvas.locator('[data-area-body="zone-0"]').press('Delete');
  await expect(zones).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'התחל ניקיון' })).toBeDisabled();
});

test('zoom and pan survive reopening and reset restores the fitted view', async ({ page }) => {
  await page.goto('/');
  const svg = page.locator('.map-canvas');
  const groups = svg.locator(':scope > g').first();
  await page.evaluate(() => document.fonts.ready);
  await expect(svg).toBeVisible();
  const original = await groups.getAttribute('transform');
  await page.getByRole('button', { name: 'התקרבות' }).click();
  const box = (await svg.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.52, box.y + box.height * 0.53);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.64, box.y + box.height * 0.6, { steps: 5 });
  await page.mouse.up();
  const custom = await groups.getAttribute('transform');
  const stored = await page.evaluate(() => localStorage.getItem('dreame.mapView.demo.main'));
  expect(custom).not.toBe(original);
  expect(JSON.parse(stored!).zoom).toBeGreaterThan(1);
  expect(JSON.parse(stored!).offset[0]).toBeGreaterThan(0);
  await page.reload();
  await page.evaluate(() => document.fonts.ready);
  await expect
    .poll(async () => {
      const attributes = (await groups.getAttribute('transform'))!.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
      const expected = custom!.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
      return Math.max(...attributes.map((value, index) => Math.abs(value - expected[index]!)));
    })
    .toBeLessThan(1.5);
  expect(await page.evaluate(() => localStorage.getItem('dreame.mapView.demo.main'))).toBe(stored);
  await page.getByRole('button', { name: 'איפוס תצוגה' }).click();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('dreame.mapView.demo.main')!))).toEqual({
    zoom: 1,
    rotation: 0,
    offset: [0, 0],
  });
});

test('a live map keeps the last revision visible during failed loads and retries safely', async ({ page }) => {
  const device = { id: 'map-robot', name: 'Test robot', model: 'test-map', firmware: '1' };
  const snapshot = (revision: string) => ({
    ...emptySnapshot,
    device,
    connection: 'online',
    phase: 'docked',
    activeMap: '1',
    maps: [{ id: '1', name: 'Floor', revision }],
  });
  let allowRevision = 'a';
  let working = true;
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      onmessage?: (event: MessageEvent) => void;
      forward = (event: Event) => this.onmessage?.(event as MessageEvent);
      constructor() {
        window.addEventListener('mock-map', this.forward);
      }
      close() {
        window.removeEventListener('mock-map', this.forward);
      }
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({ json: { csrf: 'fixture', devices: [device], snapshot: snapshot('a') } }),
  );
  await page.route('**/api/v1/maps/1?*', route =>
    working
      ? route.fulfill({ json: { ...demoMaps.main, deviceId: device.id, id: '1', revision: allowRevision } })
      : route.fulfill({ status: 503 }),
  );
  await page.route('**/api/v1/devices/map-robot/maps/1/view', route =>
    route.fulfill({ json: { zoom: 1.3, rotation: 90, offset: [0, 0] } }),
  );
  await page.goto('/');
  await expect(page.locator('.map-canvas')).toBeVisible();
  await expect(page.locator('.orientation')).toContainText(`${(demoMaps.main.rotation + 90) % 360}°`);
  working = false;
  await page.evaluate(
    value => window.dispatchEvent(new MessageEvent('mock-map', { data: JSON.stringify(value) })),
    snapshot('b'),
  );
  await expect(page.locator('.map-canvas')).toBeVisible();
  await expect(page.getByText('מפה שמורה · ייתכן שאינה מעודכנת')).toBeVisible();
  await expect(page.getByRole('button', { name: 'עריכת מפה' })).toHaveCount(0);
  const retry = page.getByRole('button', { name: 'ניסיון חוזר' });
  await expect(retry).toBeVisible();
  working = true;
  allowRevision = 'b';
  await retry.click();
  await expect(page.getByText('מפה שמורה · ייתכן שאינה מעודכנת')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'עריכת מפה' })).toBeVisible();
});

test('map has independent resets, fullscreen and two-finger zoom', async ({ page }) => {
  await page.goto('/');
  const svg = page.locator('.map-canvas');
  const orientation = page.locator('.orientation');
  const before = await orientation.textContent();
  await page.getByRole('button', { name: 'סיבוב ימינה' }).click();
  await page.getByRole('button', { name: 'התקרבות' }).click();
  await page.getByRole('button', { name: 'איפוס זווית' }).click();
  await expect(orientation).toHaveText(before!);
  const readZoom = () => page.evaluate(() => JSON.parse(localStorage.getItem('dreame.mapView.demo.main')!).zoom);
  expect(await readZoom()).toBeGreaterThan(1);
  await page.getByRole('button', { name: 'איפוס זום ומיקום' }).click();
  expect(await readZoom()).toBe(1);
  await page.getByRole('button', { name: 'מסך מלא', exact: true }).click();
  await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement?.matches('.map-card')))).toBe(true);
  await page.getByRole('button', { name: 'יציאה ממסך מלא' }).click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
  const cdp = await page.context().newCDPSession(page);
  const box = (await svg.boundingBox())!;
  const y = box.y + box.height * 0.5;
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [
      { x: box.x + box.width * 0.4, y, id: 1 },
      { x: box.x + box.width * 0.6, y, id: 2 },
    ],
  });
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [
      { x: box.x + box.width * 0.33, y, id: 1 },
      { x: box.x + box.width * 0.67, y, id: 2 },
    ],
  });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(readZoom).toBeGreaterThan(1.3);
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
