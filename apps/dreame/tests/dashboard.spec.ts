import { expect, test } from '@playwright/test';
import type { Bounds, Command, Point, Snapshot } from '../packages/api-contracts';
import { emptySnapshot } from '../packages/api-contracts';
import { mapTransform, orderedBounds } from '../packages/map-renderer/transform';
import { demoMaps } from '../apps/web/src/demo';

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
      [pa, pb].flat().forEach((v, index) => expect(v).toBeCloseTo([a, b].flat()[index], 7));
      orderedBounds(pa, pb).forEach((v, index) => expect(v).toBeCloseTo(orderedBounds(a, b)[index], 7));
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
        drive.screenToWorld(screen).forEach((v, i) => expect(v).toBeCloseTo(point[i], 7));
      }
    }
  }
});

test.describe('a browser without a saved mode', () => {
  test.use({ storageState: { cookies: [], origins: [] } });
  for (const saved of [null, 'unknown']) {
    test('opens the real vacuum, not the demonstration (' + (saved ?? 'nothing saved') + ')', async ({ page }) => {
      if (saved) await page.addInitScript(value => localStorage.setItem('dreame.mode', value), saved);
      await page.goto('/');
      await expect(page.getByRole('heading', { name: 'מפת הבית' })).toBeVisible();
      await expect(page.locator('.map-label')).toBeVisible();
      await expect(page.locator('.map-label')).not.toHaveText('מצב הדגמה');
      expect(await page.evaluate(() => localStorage.getItem('dreame.mode'))).toBe(saved);
    });
  }
});

test('Hebrew demo switches routes without changing water, and drives the cleaning controls', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.getByRole('heading', { name: 'מפת הבית' })).toBeVisible();
  await expect(page.getByRole('group', { name: 'CleanGenius', exact: true })).toHaveCount(0);
  const metrics = page.getByRole('group', { name: 'נתוני ניקיון' });
  await expect(metrics.getByText('100%')).toBeVisible();
  await expect(metrics.getByText('שטח ניקיון')).toBeVisible();
  await expect(metrics.getByText('משך ניקיון')).toBeVisible();
  await expect(page.locator('.map-header .metrics')).toHaveCount(0);
  const mapMetrics = page.locator('.map-stage .metrics .metric');
  await expect(mapMetrics).toHaveCount(3);
  const [battery, area, duration] = await Promise.all([0, 1, 2].map(index => mapMetrics.nth(index).boundingBox()));
  expect(battery!.x).toBe(area!.x);
  expect(area!.x).toBe(duration!.x);
  expect(battery!.y).toBeLessThan(area!.y);
  expect(area!.y).toBeLessThan(duration!.y);
  await expect(page.locator('.map-header .map-status')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Dreame L20 Ultra' })).toHaveCount(0);
  await expect(page.locator('.map-header').getByRole('button', { name: 'מסך מלא' })).toHaveCount(0);
  await expect(page.locator('.map-label')).toHaveText('מצב הדגמה');
  await expect(page.locator('.map-footer time')).toHaveText(/\d\d:\d\d/);
  const sequence = page.getByRole('button', { name: 'שטיפה אחרי שאיבה', exact: true });
  await sequence.click();
  await expect(sequence).toHaveAttribute('aria-pressed', 'true');
  const water = page.getByRole('group', { name: 'כמות מים' }).getByRole('button', { name: 'בינונית' });
  await expect(water).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'יסודית ואיטית', exact: true }).click();
  await expect(page.getByRole('button', { name: 'יסודית ואיטית', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(water).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'התחל ניקיון' }).click();
  await page.getByRole('button', { name: 'מנקה כעת · השהה ניקיון', exact: true }).click();
  await expect(page.getByRole('button', { name: 'המשך ניקיון', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'הניקיון הושהה · המשך ניקיון', exact: true }).click();
  await expect(page.getByRole('button', { name: 'השהה ניקיון', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'עצירה וביטול', exact: true }).click();
  await expect(page.getByRole('button', { name: 'התחל ניקיון' })).toBeEnabled();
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

test('active rooms keep their colors while other rooms turn gray, with typed cleaning paths', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'חדרים', exact: true }).click();
  await page.getByRole('button', { name: 'סלון', exact: true }).click();
  await page.getByRole('button', { name: 'פינת אוכל', exact: true }).click();
  await page.getByRole('button', { name: 'התחל ניקיון', exact: true }).click();
  await expect(page.locator('[data-room-shape="1"]')).toHaveAttribute('data-room-state', 'active');
  await expect(page.locator('[data-room-shape="3"]')).toHaveAttribute('data-room-state', 'active');
  await expect(page.locator('[data-room-shape="2"]')).toHaveCSS('fill', 'rgb(225, 228, 232)');
  await expect(page.locator('.sweep-coverage')).toBeVisible();
  await expect(page.locator('.mop-coverage')).toBeVisible();
  await page.getByRole('button', { name: 'כל הבית', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'השאר את הפעולה הקיימת' }).click();
  await expect(page.locator('[data-room-shape="1"]')).toHaveAttribute('data-room-state', 'active');
  await expect(page.locator('.room-label', { hasText: 'פינת אוכל' })).toContainText('2');
  await page.getByRole('button', { name: 'עצירה וביטול', exact: true }).click();
  await expect(page.locator('[data-room-state="muted"]')).toHaveCount(0);
});

test('area can be drawn on rotated map and the display resets independently', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'אזור', exact: true }).click();
  await page.getByRole('button', { name: 'סיבוב ימינה' }).click();
  await page.getByRole('button', { name: 'התקרבות' }).click();
  const box = (await page.locator('.map-canvas').boundingBox())!;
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
      .poll(async () => Math.max(...(await worldRect()).map((value, i) => Math.abs(value - expected[i]))))
      .toBeLessThan(1e-6);
  };
  const grid = demoMaps.main.gridSize!;
  await first.focus();
  await expect(first).toBeFocused();
  const beforeKey = await screenRect();
  const [x, y, width, height] = await worldRect();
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

test('mobile layout fits and English switches both direction and labels', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'מפת הבית' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'התחל ניקיון' })).toBeInViewport();
  const hasOverflow = () => page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  expect(await hasOverflow()).toBe(false);
  await page.getByRole('button', { name: 'הגדרות', exact: true }).click();
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await page.getByRole('button', { name: 'Dashboard' }).click();
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  await expect(page.getByRole('heading', { name: 'Home map' })).toBeVisible();
  expect(await hasOverflow()).toBe(false);
  await page.getByRole('button', { name: 'Dock station' }).click();
  await expect(page.getByRole('heading', { name: 'Consumables' })).toBeVisible();
  await page.getByRole('button', { name: 'Cleaning history' }).click();
  await expect(page.getByRole('table')).toBeVisible();
});

test('closing the settings panel leaves cleaning actions accessible', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'כיווץ הגדרות' }).click();
  await expect(page.getByRole('button', { name: 'התחל ניקיון' })).toBeInViewport();
  await page.getByRole('button', { name: 'התחל ניקיון' }).click();
  await expect(page.getByRole('button', { name: 'השהה ניקיון', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'הצג הגדרות ניקיון' }).click();
  await expect(page.getByRole('heading', { name: 'איפה לנקות?' })).toBeVisible();
});

test('dashboard can pause, resume and cancel station work and replace drying after confirmation', async ({ page }) => {
  await page.goto('/');
  const controls = page.locator('.dashboard .controls');
  await controls.getByRole('button', { name: 'שטיפת מגבים', exact: true }).click();
  const status = page.locator('.map-status .control-state');
  await expect(status).toHaveText('המגבים נשטפים');
  await controls.getByRole('button', { name: 'השהיית שטיפת מגבים' }).click();
  await expect(status).toHaveText('שטיפת המגבים הושהתה');
  await controls.getByRole('button', { name: 'המשך שטיפת מגבים' }).click();
  await expect(status).toHaveText('המגבים נשטפים');
  await controls.getByRole('button', { name: 'עצירה וביטול' }).click();
  await page.getByRole('button', { name: 'השאר את הפעולה הקיימת' }).click();
  await expect(status).toHaveText('המגבים נשטפים');
  await controls.getByRole('button', { name: 'עצירה וביטול' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'עצירה וביטול' }).click();
  await expect(controls.getByRole('button', { name: 'התחל ניקיון', exact: true })).toBeEnabled();
  await controls.getByRole('button', { name: 'ייבוש מגבים', exact: true }).click();
  await expect(controls.getByRole('button', { name: 'עצירת ייבוש', exact: true })).toHaveAttribute(
    'data-active-action',
    'true',
  );
  await expect(status).toHaveText('המגבים מתייבשים');
  await controls.getByRole('button', { name: 'התחל ניקיון חדש', exact: true }).click();
  await page.getByRole('button', { name: 'בטל את הפעולה והמשך' }).click();
  await expect(status).toHaveText('מנקה כעת');
  await controls.getByRole('button', { name: 'שטיפה אחרי שאיבה', exact: true }).click();
  await page.getByRole('button', { name: 'בטל את הפעולה והמשך' }).click();
  await expect(controls.getByRole('button', { name: 'שטיפה אחרי שאיבה', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(controls.getByRole('button', { name: 'התחל ניקיון', exact: true })).toBeEnabled();
});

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

test('Dreame reconnects to one event stream and discards observations from the closed stream', async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    let opened = 0;
    window.EventSource = class extends EventTarget {
      onerror: ((event: Event) => void) | undefined;
      onmessage: ((event: MessageEvent) => void) | undefined;
      readonly index = ++opened;

      constructor() {
        super();
        document.documentElement.dataset.fixtureStreams = String(opened);
        window.addEventListener('fixture-dreame-event', event => {
          const { detail } = event as CustomEvent<{ index: number; data?: string }>;
          if (detail.index !== this.index) return;
          // Simulate a callback already queued when the connection closed.
          if (detail.data !== undefined) this.onmessage?.(new MessageEvent('message', { data: detail.data }));
          else this.onerror?.(new Event('error'));
        });
      }

      close() {
        document.documentElement.dataset.fixtureClosedStream = String(this.index);
      }
    } as unknown as typeof EventSource;
  });
  const device = { id: 'robot', name: 'Reconnect fixture', model: 'test-model', firmware: '1.0' };
  const snapshot = { ...emptySnapshot, connection: 'online', phase: 'docked', device, battery: 57 };
  let reads = 0;
  await page.route('**/api/v1/session', route => {
    reads++;
    return route.fulfill({ json: { csrf: 'test', devices: [device], snapshot } });
  });
  const streamEvent = (index: number, data?: string) =>
    page.evaluate(detail => window.dispatchEvent(new CustomEvent('fixture-dreame-event', { detail })), { index, data });
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-fixture-streams', '1');
  const initialReads = reads; // React may abort an initial request when probing effect cleanup in DEV.
  const start = page.getByRole('button', { name: 'התחל ניקיון', exact: true });
  await expect(start).toBeEnabled();
  await streamEvent(1);
  await expect(page.locator('html')).toHaveAttribute('data-fixture-closed-stream', '1');
  await expect(start).toBeDisabled();
  await page.clock.fastForward(2500);
  await expect(page.locator('html')).toHaveAttribute('data-fixture-streams', '2');
  expect(reads).toBe(initialReads + 1);
  await streamEvent(1, JSON.stringify({ ...snapshot, phase: 'cleaning', battery: 99 }));
  await expect(start).toBeDisabled();
  await streamEvent(2, JSON.stringify(snapshot));
  await expect(start).toBeEnabled();
  await streamEvent(1, JSON.stringify({ ...snapshot, phase: 'cleaning', battery: 99 }));
  await expect(start).toBeEnabled();
});

for (const mount of ['', '/apps/dreame'])
  test(
    'creates an explicitly confirmed room schedule and opens an uploaded obstacle photo' +
      (mount ? ' through the gateway mount' : ''),
    async ({ page }) => {
      const device = { id: 'robot', name: 'Robot', model: 'test-model', firmware: '1.0' };
      await page.addInitScript(() => {
        localStorage.setItem('dreame.mode', 'live');
        window.EventSource = class {
          close() {}
        } as unknown as typeof EventSource;
      });
      await page.route('**/api/v1/session', route =>
        route.fulfill({
          json: {
            csrf: 'test',
            devices: [device],
            snapshot: {
              ...emptySnapshot,
              connection: 'online',
              phase: 'docked',
              device,
              activeMap: '7',
              maps: [{ id: '7', name: 'Ground floor', revision: 'floor-v1' }],
              wetness: 20,
              mode: 'mop',
            },
          },
        }),
      );
      let mapReads = 0;
      await page.route('**/api/v1/maps/7?*', route => {
        const url = new URL(route.request().url());
        expect(url.pathname).toBe(mount + '/api/v1/maps/7');
        expect(url.searchParams.get('deviceId')).toBe(device.id);
        expect(url.searchParams.get('revision')).toBe('floor-v1');
        mapReads++;
        return route.fulfill({
          json: {
            deviceId: device.id,
            id: '7',
            name: 'Ground floor',
            revision: 'floor-v1',
            rotation: 0,
            bounds: [0, 0, 200, 200],
            shapes: [],
            carpet: [],
            walls: [],
            noGo: [],
            rooms: [{ id: 2, name: 'המטבח', center: [50, 50] }],
          },
        });
      });
      let created = false;
      await page.route('**/api/v1/schedules', route =>
        route.fulfill({
          json: {
            supported: true,
            revision: created ? 'list-v2' : 'list-v1',
            items: created
              ? [{ id: 1, time: '15:20', days: Array(7).fill(true), weekly: true, enabled: true, rooms: [2] }]
              : [],
          },
        }),
      );
      await page.route('**/api/v1/commands', route => {
        const body = route.request().postDataJSON();
        expect(body).toMatchObject({
          deviceId: device.id,
          command: {
            kind: 'schedule',
            revision: 'list-v1',
            change: {
              kind: 'add',
              draft: { floor: '7', mapRevision: 'floor-v1', rooms: [2], time: '15:20', mode: 1, wetness: 20 },
            },
          },
        });
        created = true;
        return route.fulfill({ json: { id: body.id, status: 'verified' } });
      });
      // An unmarked mounted page asks the gateway which role the account has.
      if (mount)
        await page.route(
          url => url.pathname === '/api/v1/status',
          route => route.fulfill({ json: { role: 'control' } }),
        );
      await page.route('**/api/v1/obstacles', route =>
        route.fulfill({ json: [{ id: 'server-selected-id', pet: false }] }),
      );
      await page.route('**/api/v1/obstacles/server-selected-id/photo', route => {
        expect(new URL(route.request().url()).pathname).toBe(mount + '/api/v1/obstacles/server-selected-id/photo');
        return route.fulfill({
          contentType: 'image/png',
          body: Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQI12NgYGBgAAAABQABXvMqOgAAAABJRU5ErkJggg==',
            'base64',
          ),
        });
      });
      await page.goto(mount + '/');
      await expect(page.locator('.dashboard .map-canvas')).toBeVisible();
      await page.getByRole('button', { name: 'תזמון', exact: true }).click();
      await page.getByRole('button', { name: 'תזמן ניקיון' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('שעת התחלה').fill('15:20');
      await dialog.getByRole('button', { name: 'המטבח' }).click();
      await dialog.getByRole('button', { name: 'שמירה' }).click();
      await expect(page.locator('.schedule-list')).toContainText('15:20');
      expect(mapReads).toBe(1);
      await page.getByRole('button', { name: 'תמונות', exact: true }).click();
      await page.getByRole('button', { name: 'תמונת מכשול 1' }).click();
      const photo = page.getByRole('dialog').getByRole('img', { name: 'תמונת מכשול' });
      await expect(photo).toBeVisible();
      await expect.poll(() => photo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    },
  );

for (const [name, reply] of [
  ['the gateway cannot be asked', { status: 503, json: {} }],
  ['the gateway reports a view-only account', { json: { role: 'view' } }],
  ['the gateway reply names no known role', { json: { role: 'owner' } }],
] as const)
  test('a mounted page stays read-only when ' + name, async ({ page }) => {
    const device = { id: 'robot', name: 'Robot', model: 'test-model', firmware: '1.0' };
    const writes: string[] = [];
    page.on('request', request => {
      if (!['GET', 'HEAD'].includes(request.method())) writes.push(request.url());
    });
    await page.addInitScript(() => {
      localStorage.setItem('dreame.mode', 'live');
      window.EventSource = class {
        close() {}
      } as unknown as typeof EventSource;
    });
    await page.route(
      url => url.pathname === '/api/v1/status',
      route => route.fulfill(reply),
    );
    await page.route('**/api/v1/session', route =>
      route.fulfill({
        json: {
          csrf: 'test',
          devices: [device],
          snapshot: { ...emptySnapshot, connection: 'online', phase: 'docked', device },
        },
      }),
    );
    await page.goto('/apps/dreame/');
    await expect(page.locator('.map-warning[data-note="true"]')).toBeVisible();
    expect(writes).toEqual([]);
  });

test('desktop dashboard panels share their top and bottom edges', async ({ page }) => {
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1366, height: 768 },
    { width: 1440, height: 930 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto('/');
    await page.evaluate(() => document.fonts.ready);
    const map = (await page.locator('.dashboard > .map-card').boundingBox())!;
    const controls = page.locator('.dashboard > .controls');
    const panel = (await controls.boundingBox())!;
    expect(panel.y).toBeCloseTo(map.y, 0);
    expect(panel.y + panel.height).toBeCloseTo(map.y + map.height, 0);
    const header = (await controls.locator('.scope-header').boundingBox())!;
    const scope = (await controls.locator('.scope-options').boundingBox())!;
    expect(scope.y - header.y - header.height).toBeGreaterThan(0);
    await expect(controls.locator('.action-group')).toBeInViewport({ ratio: 1 });
    expect(await controls.evaluate(element => element.scrollHeight === element.clientHeight)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(viewport.height);
  }
});

test('live faults show short explanations and offer help, with a fallback for unfamiliar codes', async ({ page }) => {
  const device = { id: 'fault-robot', name: 'Robot', model: 'test-model', firmware: '1.0' };
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      close() {}
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'test-only',
        devices: [device],
        snapshot: {
          ...emptySnapshot,
          device,
          connection: 'online',
          phase: 'error',
          warning: 12,
          faults: [
            { code: 12, meaning: 12 },
            { code: 114, meaning: 114 },
            { code: 999, meaning: 999 },
          ],
        },
      },
    }),
  );
  await page.goto('/');
  await expect(page.locator('.fault-banner').filter({ hasText: 'קוד תקלה' })).toHaveCount(0);
  await expect(page.locator('.fault-banner[data-note]')).toContainText('השטיפה הסתיימה');
  await expect(page.locator('.fault-banner[data-note]').getByRole('button')).toHaveCount(0);
  await page.getByRole('button', { name: 'פירוט ופתרון · המברשת הראשית תקועה', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('הסירו שיער או חוטים');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'פירוט ופתרון · הקוד לא מזוהה עבור השואב', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('הקוד לא מזוהה');
});

test('mop water controls skip null wetness and normal receipts dismiss while a rejection stays visible', async ({
  page,
}) => {
  const device = { id: 'water-robot', name: 'Robot', model: 'test-model', firmware: '1.0' };
  let wetness: number | null = null;
  let reject = false;
  await page.clock.install();
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      close() {}
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'test-only',
        devices: [device],
        snapshot: {
          ...emptySnapshot,
          device,
          connection: 'online',
          phase: 'docked',
          wetness,
          water: wetness == null ? 'medium' : null,
          waterLevels: ['low', 'medium', 'high'],
        },
      },
    }),
  );
  await page.route('**/api/v1/commands', async route => {
    expect(route.request().postDataJSON().command).toEqual(
      wetness == null ? { kind: 'water', value: 'high' } : { kind: 'wetness', value: 22 },
    );
    await route.fulfill(
      reject ? { status: 422 } : { json: { id: route.request().postDataJSON().id, status: 'accepted' } },
    );
  });
  // A command the engine refused before it sent anything has no record there.
  await page.route('**/api/v1/commands/*', route => route.fulfill({ status: 404 }));
  await page.goto('/');
  await expect(page.getByLabel('רטיבות מגבים')).toHaveCount(0);
  await page.getByRole('group', { name: 'כמות מים' }).getByRole('button', { name: 'גבוהה' }).click();
  const notice = page.locator('.dreame-notices .operation-toast');
  await expect(notice).toContainText('השואב אישר קבלת פקודה');
  await page.clock.fastForward(5500);
  await expect(notice).toHaveCount(0);

  wetness = 32;
  reject = true;
  await page.reload();
  const selector = page.getByRole('slider', { name: 'רטיבות מגבים' });
  await expect(selector).toHaveValue('32');
  await expect(page.getByLabel('כמות מים')).toHaveCount(0);
  await selector.fill('22');
  await page.getByRole('button', { name: 'שמירה', exact: true }).click();
  await expect(notice).toContainText('השינוי ברטיבות המגבים נדחה');
  await page.clock.fastForward(7000);
  await expect(notice).toContainText('השינוי ברטיבות המגבים נדחה');
  await notice.getByRole('button', { name: 'אישור' }).click();
  await expect(notice).toHaveCount(0);
});

// A refusal says that the service did not accept a write, not that nothing reached the robot.
async function refusedWetness(
  page: import('@playwright/test').Page,
  refusal: { status: number; headers?: Record<string, string> },
  record?: { status: number; json?: unknown },
) {
  const device = { id: 'water-robot', name: 'Robot', model: 'test-model', firmware: '1.0' };
  const lookups: string[] = [];
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      close() {}
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'test-only',
        devices: [device],
        snapshot: {
          ...emptySnapshot,
          device,
          connection: 'online',
          phase: 'docked',
          wetness: 32,
          waterLevels: ['low', 'medium', 'high'],
        },
      },
    }),
  );
  await page.route('**/api/v1/commands', route => route.fulfill({ ...refusal, json: { reason: 'mapHoldConflict' } }));
  await page.route('**/api/v1/commands/*', route => {
    const url = route.request().url();
    lookups.push(url);
    // The record is of the command that was asked about.
    const id = new URL(url).pathname.split('/').pop();
    return route.fulfill(
      record ? { ...record, json: record.json && { ...(record.json as object), id } } : { status: 404 },
    );
  });
  await page.goto('/');
  await page.getByRole('slider', { name: 'רטיבות מגבים' }).fill('22');
  await page.getByRole('button', { name: 'שמירה', exact: true }).click();
  return { lookups, notice: page.locator('.dreame-notices .operation-toast') };
}

test('a refusal the service marked as sent-to-nothing is shown at once, without asking for a receipt', async ({
  page,
}) => {
  const { lookups, notice } = await refusedWetness(page, { status: 409, headers: { 'X-HomeHub-Dispatch': 'none' } });
  await expect(notice).toContainText('לא ניתן לבצע את הפעולה תחת האזור הזמני');
  expect(lookups).toEqual([]);
});

test('an unmarked refusal is checked against the record of the command before it is called a rejection', async ({
  page,
}) => {
  const { lookups, notice } = await refusedWetness(page, { status: 422 }, { status: 404 });
  await expect(notice).toContainText('השינוי ברטיבות המגבים נדחה');
  expect(lookups).toHaveLength(1);
});

test('an unmarked refusal for a command the engine did send is shown by its record, not as a rejection', async ({
  page,
}) => {
  const { notice } = await refusedWetness(page, { status: 422 }, { status: 200, json: { status: 'accepted' } });
  await expect(notice).toContainText('השואב אישר קבלת פקודה');
  await expect(notice).not.toContainText('נדחה');
});

test('an unmarked refusal whose record cannot be read is unknown, never a rejection', async ({ page }) => {
  const { notice } = await refusedWetness(page, { status: 422 }, { status: 503 });
  await expect(notice).toContainText('לא התקבל אישור');
  await expect(notice).not.toContainText('נדחה');
});

test('account settings switch robots and command payloads target the newly selected robot', async ({ page }) => {
  const first = { id: 'robot-one', name: 'First robot', model: 'first-model', firmware: '1.0' };
  const second = { id: 'robot-two', name: 'Second robot', model: 'second-model', firmware: '2.0' };
  const online = { ...emptySnapshot, connection: 'online', phase: 'docked' };
  let restoring = true;
  let selected = first;
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      onmessage?: (event: MessageEvent) => void;
      forward = (event: Event) => this.onmessage?.(event as MessageEvent);
      constructor() {
        window.addEventListener('mock-snapshot', this.forward);
        document.documentElement.dataset.mockEventSource = 'ready';
      }
      close() {
        window.removeEventListener('mock-snapshot', this.forward);
      }
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'test-only',
        devices: restoring ? [] : [first, second],
        snapshot: restoring
          ? { ...emptySnapshot, connection: 'connecting' }
          : { ...online, device: selected, coordinationArmed: selected.id === first.id },
      },
    }),
  );
  await page.route('**/api/v1/device', async route => {
    expect(route.request().postDataJSON()).toEqual({ id: second.id });
    selected = second;
    await route.fulfill({ json: { ...online, device: selected, coordinationArmed: selected.id === first.id } });
  });
  await page.route('**/api/v1/commands', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: [] });
    expect(route.request().postDataJSON()).toMatchObject({ deviceId: second.id, command: { kind: 'start' } });
    await route.fulfill({ json: { id: route.request().postDataJSON().id, status: 'accepted' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'הגדרות', exact: true }).click();
  const picker = page.getByLabel('מעבר בין השואבים');
  await expect(page.locator('html')).toHaveAttribute('data-mock-event-source', 'ready');
  restoring = false;
  await page.evaluate(
    snapshot =>
      window.dispatchEvent(
        new MessageEvent('mock-snapshot', {
          data: JSON.stringify(snapshot),
        }),
      ),
    { ...online, device: first, devices: [first, second], coordinationArmed: true },
  );
  await expect(picker).toHaveValue(first.id);
  await picker.selectOption(second.id);
  await expect(picker).toHaveValue(second.id);
  await expect(page.getByText(second.model, { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: 'הגדרות', exact: true }).click();
  await expect(picker).toHaveValue(second.id);
  await page.getByRole('button', { name: 'לוח שליטה', exact: true }).click();
  const sent = page.waitForRequest(request => request.url().endsWith('/api/v1/commands'));
  await page.getByRole('button', { name: 'התחל ניקיון', exact: true }).click();
  expect((await sent).postDataJSON()).toMatchObject({ deviceId: second.id });
});

test('two tabs pin their own robots and a lost reply is looked up on the original runtime', async ({
  page,
  context,
}) => {
  const first = { id: '08d21cda-85cc-40f2-970e-28d6e0addaf8', name: 'First robot', model: 'L20', firmware: '1' };
  const second = { id: '85b21352-d356-44da-9cdb-1ec202553a83', name: 'Second robot', model: 'X40', firmware: '1' };
  const devices = [first, second];
  const firstGeneration = 'cd021805-b2cd-4776-95e2-43c00abef5fa';
  const secondGeneration = 'f78d263b-5854-431e-8c55-802060d7224a';
  const live = (device: typeof first) => ({
    ...emptySnapshot,
    connection: 'online',
    phase: 'docked',
    device,
    devices,
    runtimeGeneration: device.id === first.id ? firstGeneration : secondGeneration,
  });
  let preferred = first;
  const commandSeen = Promise.withResolvers<void>();
  const failWrite = Promise.withResolvers<void>();
  const receipts: string[] = [];
  await context.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    const connections: { url: string; deliver: (data: unknown) => void }[] = [];
    window.addEventListener('mock-robot-event', event => {
      const { index, snapshot } = (event as CustomEvent<{ index: number; snapshot: unknown }>).detail;
      connections[index]?.deliver(snapshot);
    });
    window.EventSource = class {
      onmessage?: (event: MessageEvent) => void;
      constructor(url: string) {
        connections.push({
          url,
          deliver: data => this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(data) })),
        });
        document.documentElement.dataset.fixtureDeviceStream =
          new URL(url, location.href).searchParams.get('runtimeDevice') ?? '';
      }
      close() {}
    } as unknown as typeof EventSource;
  });
  await context.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'fixture',
        devices,
        deviceRouting: true,
        snapshot: live(preferred),
      },
    }),
  );
  await context.route('**/api/v1/device', route => {
    const { id, viewOnly } = route.request().postDataJSON();
    const target = devices.find(robot => robot.id === id)!;
    if (!viewOnly) preferred = target;
    return route.fulfill({ json: live(target) });
  });
  await context.route(/\/api\/v1\/commands(?:\/[^?]+)?\?/, async route => {
    const url = new URL(route.request().url());
    const device = url.searchParams.get('runtimeDevice');
    if (route.request().method() === 'POST') {
      expect(route.request().postDataJSON()).toMatchObject({ deviceId: device, command: { kind: 'start' } });
      expect(url.searchParams.get('runtimeGeneration')).toBe(device === first.id ? firstGeneration : secondGeneration);
      if (device === first.id) {
        commandSeen.resolve();
        await failWrite.promise;
        return route.abort('failed');
      }
      return route.fulfill({ json: { id: route.request().postDataJSON().id, status: 'accepted' } });
    }
    if (url.pathname.endsWith('/commands')) return route.fulfill({ json: [] });
    receipts.push(device!);
    expect(url.searchParams.get('runtimeGeneration')).toBe(firstGeneration);
    return route.fulfill({ json: { id: url.pathname.split('/').at(-1), deviceId: first.id, status: 'unknown' } });
  });
  const start = page.getByRole('button', { name: 'התחל ניקיון', exact: true });
  const picker = page.getByLabel('מעבר בין השואבים');
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-fixture-device-stream', first.id);
  const other = await context.newPage();
  await other.goto('/');
  await expect(other.locator('html')).toHaveAttribute('data-fixture-device-stream', first.id);
  await start.click();
  await commandSeen.promise;
  await page.getByRole('button', { name: 'הגדרות', exact: true }).click();
  await expect(picker).toBeEnabled();
  await picker.selectOption(second.id);
  await expect(picker).toHaveValue(second.id);
  await page.evaluate(
    snapshot => {
      for (const index of [0, 1])
        window.dispatchEvent(new CustomEvent('mock-robot-event', { detail: { index, snapshot } }));
    },
    { ...live(first), phase: 'cleaning' },
  );
  await other.getByRole('button', { name: 'הגדרות', exact: true }).click();
  await expect(other.getByLabel('מעבר בין השואבים')).toHaveValue(first.id);
  await expect(picker).toHaveValue(second.id);
  await other.reload();
  await expect(other.locator('html')).toHaveAttribute('data-fixture-device-stream', first.id);
  await page.getByRole('button', { name: 'לוח שליטה', exact: true }).click();
  await expect(start).toBeEnabled();
  failWrite.resolve();
  await expect.poll(() => receipts).toEqual([first.id]);
  await expect(page.getByText('לא התקבל אישור. בדקו את מצב השואב לפני ניסיון נוסף.')).toHaveCount(0);
  await start.click();
});

test('a new tab opens the robot last chosen in this browser, then the home default, skipping robots that are gone', async ({
  page,
  context,
}) => {
  const robot = (id: string, name: string, model: string) => ({ id, name, model, firmware: '1' });
  const first = robot('3f1c9a52-7d0b-4c8e-9a61-2f4e8b7d5c10', 'First robot', 'L20');
  const second = robot('6a2d8e14-93c5-4f7a-b0d2-8c1e5f9a3b27', 'Second robot', 'X40');
  const third = robot('9b4e7c36-1a8f-4d2b-8e5c-3d7f0a6b2c48', 'Third robot', 'S10');
  const gone = '0c5d2f87-4e1a-4b9c-a3d6-7f8e2b1c9d05';
  const devices = [first, second, third];
  const live = (device: typeof first) => ({
    ...emptySnapshot,
    connection: 'online',
    phase: 'docked',
    device,
    devices,
    runtimeGeneration: device.id.replace(/^./, 'e'),
  });
  let defaultDevice = { id: second.id, conflict: false };
  let refuseDefault = false;
  const selections: unknown[] = [];
  const defaults: unknown[] = [];
  await context.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      constructor(url: string) {
        document.documentElement.dataset.fixtureDeviceStream =
          new URL(url, location.href).searchParams.get('runtimeDevice') ?? '';
      }
      close() {}
    } as unknown as typeof EventSource;
  });
  // The engine on this computer shows the first robot.
  await context.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'fixture',
        devices,
        deviceRouting: true,
        snapshot: live(first),
        defaultDevice,
      },
    }),
  );
  await context.route('**/api/v1/device', route => {
    const selection = route.request().postDataJSON();
    selections.push(selection);
    return route.fulfill({ json: live(devices.find(device => device.id === selection.id)!) });
  });
  await context.route('**/api/v1/default-device', route => {
    const choice = route.request().postDataJSON();
    defaults.push(choice);
    if (refuseDefault) {
      // Another computer changed the default first.
      defaultDevice = { id: third.id, conflict: true };
      return route.fulfill({ status: 409, json: {} });
    }
    defaultDevice = { id: choice.id, conflict: false };
    return route.fulfill({ json: defaultDevice });
  });
  const stream = (tab: typeof page) => tab.locator('html');
  const settings = (tab: typeof page) => tab.getByRole('button', { name: 'הגדרות', exact: true }).click();
  const homeDefault = page.getByLabel('שואב ברירת מחדל לבית');

  // Nothing was chosen in this browser yet: the home default opens, not the engine's robot.
  await page.goto('/');
  await expect(stream(page)).toHaveAttribute('data-fixture-device-stream', second.id);
  expect(selections).toEqual([{ id: second.id, viewOnly: true }]);
  // A robot last chosen here that is no longer listed is skipped.
  await page.evaluate(id => localStorage.setItem('dreame.device.last', id), gone);
  const skipped = await context.newPage();
  await skipped.goto('/');
  await expect(stream(skipped)).toHaveAttribute('data-fixture-device-stream', second.id);
  await skipped.close();

  // An explicit choice is remembered for the next tab of this browser, ahead of the home default.
  await settings(page);
  await page.getByLabel('מעבר בין השואבים').selectOption(third.id);
  await expect(page.getByLabel('מעבר בין השואבים')).toHaveValue(third.id);
  expect(await page.evaluate(() => localStorage.getItem('dreame.device.last'))).toBe(third.id);
  const next = await context.newPage();
  await next.goto('/');
  await expect(stream(next)).toHaveAttribute('data-fixture-device-stream', third.id);
  // The tab keeps its own robot after a reload even when the browser's last choice changes.
  await page.evaluate(id => localStorage.setItem('dreame.device.last', id), first.id);
  await next.reload();
  await expect(stream(next)).toHaveAttribute('data-fixture-device-stream', third.id);
  await next.close();

  // Changing the home default switches nothing here and sends the default the page showed.
  await expect(homeDefault).toHaveValue(second.id);
  const before = selections.length;
  await homeDefault.selectOption(first.id);
  await expect(homeDefault).toHaveValue(first.id);
  expect(defaults).toEqual([{ id: first.id, expected: second.id }]);
  expect(selections).toHaveLength(before);
  await expect(page.getByLabel('מעבר בין השואבים')).toHaveValue(third.id);
  // A default changed meanwhile on another computer is shown, with why the choice was not kept.
  refuseDefault = true;
  await homeDefault.selectOption('');
  await expect(homeDefault).toHaveValue(third.id);
  await expect(page.getByText('במחשב אחר נבחרה ברירת מחדל אחרת באותו זמן, ולכן נשמרה הבחירה שלו.')).toBeVisible();
  await expect(page.locator('.dreame-notices')).toContainText('ברירת המחדל לא נשמרה');
  expect(defaults.at(-1)).toEqual({ id: null, expected: first.id });

  // A view-only account follows the engine's robot and cannot change the default.
  const viewer = await context.newPage();
  await viewer.route(
    url => url.pathname === '/',
    async route => {
      const response = await route.fetch();
      const body = (await response.text()).replace(
        '</head>',
        '<meta name="homehub-gateway-role" content="view"></head>',
      );
      await route.fulfill({ response, body });
    },
  );
  const writes = selections.length;
  await viewer.goto('/');
  await expect(stream(viewer)).toHaveAttribute('data-fixture-device-stream', first.id);
  await settings(viewer);
  await expect(viewer.getByLabel('שואב ברירת מחדל לבית')).toBeDisabled();
  expect(selections).toHaveLength(writes);
});

test('Asia Pacific sends SG and a sign-in completed in another tab opens the device picker', async ({ page }) => {
  let authenticated = false;
  const device = { id: 'test-robot', name: 'Test robot', model: 'test.vacuum', firmware: '1.0' };
  await page.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'test-only',
        snapshot: { ...emptySnapshot, connection: authenticated ? 'selectDevice' : 'signedOut' },
        devices: authenticated ? [device] : [],
      },
    }),
  );
  await page.route('**/api/v1/events', route =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body: ':ready\n\n' }),
  );
  await page.route('**/api/v1/login', async route => {
    expect(route.request().postDataJSON().region).toBe('sg');
    authenticated = true;
    await route.fulfill({ status: 409 });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'חיבור שואב' }).click();
  const region = page.getByLabel('אזור החשבון');
  await region.selectOption({ label: 'אסיה–פסיפיק / סינגפור (SG)' });
  await page.getByLabel('כתובת דוא״ל').fill('test@example.invalid');
  await page.getByLabel('סיסמה').fill('synthetic-password');
  await page.getByRole('button', { name: 'התחברות', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('heading')).toHaveText('בחירת שואב');
  await expect(page.getByRole('dialog').getByText('Test robot')).toBeVisible();
});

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
  const box = (await page.locator('.map-canvas').boundingBox())!;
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
      return Math.max(...attributes.map((value, index) => Math.abs(value - expected[index])));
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

test('live room profiles and topology edits preserve device and map identity', async ({ page }) => {
  const device = { id: 'profile-robot', name: 'Robot', model: 'fixture', firmware: '1' };
  const floor = {
    ...demoMaps.main,
    id: '1',
    revision: 'floor-revision',
    gridSize: 10,
    rooms: demoMaps.main.rooms.map((room, index) => ({
      ...room,
      neighbours: index === 0 ? [demoMaps.main.rooms[1].id] : index === 1 ? [demoMaps.main.rooms[0].id] : [],
    })),
  };
  const [a, b] = floor.rooms;
  let profileReads = 0;
  const commands: Record<string, unknown>[] = [];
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
  const box = (await page.locator('.map-canvas').boundingBox())!;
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
      { kind: 'mode', value: 'both' },
    ]);
  });
}

test('maintenance resets only the confirmed counter and history shows each job path', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'תחנת עגינה', exact: true }).click();
  const sensors = page.locator('.life').filter({ hasText: 'חיישנים' });
  await expect(sensors).toContainText('8 שעות נותרו');
  await expect(page.locator('.life').filter({ hasText: 'יוני כסף' })).toContainText('65%');
  await page.getByRole('button', { name: 'איפוס מונה · חיישנים' }).click();
  const confirm = page.getByRole('dialog');
  await expect(confirm).toContainText('חיישנים');
  await confirm.getByRole('button', { name: 'איפוס מונה', exact: true }).click();
  await expect(sensors).toContainText('100%');
  await expect(page.locator('.life').filter({ hasText: 'יוני כסף' })).toContainText('65%');
  await page.getByRole('button', { name: 'היסטוריית ניקיון', exact: true }).click();
  const jobs = page.getByRole('button', { name: /הצגת הניקיון/ });
  await jobs.first().click();
  await expect(page.getByRole('heading', { name: 'מפת הניקיון' })).toBeVisible();
  const path = page.locator('.history-map .clean-path');
  const first = await path.getAttribute('d');
  await jobs.nth(1).click();
  await expect(path).toBeVisible();
  await expect(path).not.toHaveAttribute('d', first!);
});

test('a local exclusion shortcut can pause and resume the same cleaning stage', async ({ page }) => {
  const device = { id: 'shortcut-executor', name: 'Robot', model: 'fixture', firmware: '1' };
  let snapshot: Snapshot = {
    ...emptySnapshot,
    connection: 'online',
    device,
    phase: 'cleaning',
    cleaningJob: true,
    cleaningScope: 'rooms',
    workActive: true,
    canCancel: true,
    exclusionBusy: true,
    exclusionCanPause: true,
  };
  const sent: string[] = [];
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      onmessage?: (event: MessageEvent) => void;
      forward = (event: Event) => this.onmessage?.(event as MessageEvent);
      constructor() {
        window.addEventListener('shortcut-stage', this.forward);
      }
      close() {
        window.removeEventListener('shortcut-stage', this.forward);
      }
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({ json: { csrf: 'fixture', devices: [device], snapshot } }),
  );
  await page.route('**/api/v1/commands', async route => {
    const body = route.request().postDataJSON();
    sent.push(body.command.kind);
    snapshot = { ...snapshot, phase: body.command.kind === 'pause' ? 'paused' : 'cleaning' };
    await route.fulfill({ json: { id: body.id, status: 'verified' } });
    await page.evaluate(
      value => window.dispatchEvent(new MessageEvent('shortcut-stage', { data: JSON.stringify(value) })),
      snapshot,
    );
  });
  await page.goto('/');
  const mainAction = page.locator('.action-group > .primary-button');
  await expect(mainAction).toBeEnabled();
  await mainAction.click();
  await expect(mainAction).toContainText('המשך');
  await mainAction.click();
  await expect.poll(() => [...sent]).toEqual(['pause', 'resume']);
  snapshot = { ...snapshot, exclusionCanPause: false };
  await page.evaluate(
    value => window.dispatchEvent(new MessageEvent('shortcut-stage', { data: JSON.stringify(value) })),
    snapshot,
  );
  await expect(mainAction).toBeDisabled();
});

test('external cleaning jobs report scope, targets and settings without submitting a new plan', async ({ page }) => {
  const device = { id: 'external-robot', name: 'Robot', model: 'fixture', firmware: '1' };
  const floor = { ...demoMaps.main, id: '1', revision: 'a' };
  let snapshot: Snapshot = {
    ...emptySnapshot,
    connection: 'online',
    phase: 'cleaning',
    device,
    cleaningJob: true,
    cleaningScope: 'rooms',
    workActive: true,
    canCancel: true,
    activeMap: floor.id,
    maps: [{ id: floor.id, name: floor.name, revision: floor.revision }],
    live: { id: floor.id, activeRooms: [1, 2] },
    freshness: { http: 'fresh', mqtt: 'fresh', geometryAt: Date.now(), progressAt: Date.now() },
    mode: 'both',
    modes: ['sweep', 'mop', 'both'],
    suction: 'strong',
    suctionLevels: ['quiet', 'standard', 'strong'],
    route: 'quick',
    routes: ['standard', 'quick'],
    wetness: 23,
  };
  const sent: { id: string; command: Command; interrupt?: boolean }[] = [];
  let stopStatus: 'stopUnconfirmed' | 'verified' = 'stopUnconfirmed';
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      onmessage?: (event: MessageEvent) => void;
      forward = (event: Event) => this.onmessage?.(event as MessageEvent);
      constructor() {
        window.addEventListener('mock-job', this.forward);
      }
      close() {
        window.removeEventListener('mock-job', this.forward);
      }
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({ json: { csrf: 'fixture', devices: [device], snapshot } }),
  );
  await page.route('**/api/v1/maps/1?*', route => route.fulfill({ json: { ...floor, deviceId: device.id } }));
  await page.route('**/api/v1/commands', route => {
    const body = route.request().postDataJSON();
    sent.push(body);
    return body.command.kind === 'stop' ? route.fulfill({ json: { id: body.id, status: stopStatus } }) : route.abort();
  });
  const publish = async (update: Partial<Snapshot>) => {
    snapshot = { ...snapshot, ...update };
    await page.evaluate(
      value => window.dispatchEvent(new MessageEvent('mock-job', { data: JSON.stringify(value) })),
      snapshot,
    );
  };
  await page.goto('/');
  const all = page.getByRole('button', { name: 'כל הבית', exact: true });
  const rooms = page.getByRole('button', { name: 'חדרים', exact: true });
  const zone = page.getByRole('button', { name: 'אזור', exact: true });
  const wetness = page.getByRole('slider', { name: 'רטיבות מגבים', exact: true });
  await expect(rooms).toHaveAttribute('aria-pressed', 'true');
  await expect(all).toHaveAttribute('aria-pressed', 'false');
  await expect(rooms).toBeDisabled();
  await expect(all).toBeEnabled();
  await expect(zone).toBeEnabled();
  const dialog = page.getByRole('dialog', { name: 'לשנות את יעד הניקיון?' });
  const keep = dialog.getByRole('button', { name: 'השאר את הפעולה הקיימת' });
  const confirm = dialog.getByRole('button', { name: 'הפסק את הניקיון ושנה יעד' });
  await all.click();
  await expect(dialog).toBeVisible();
  await expect(keep).toBeFocused();
  await expect(dialog.locator('.work-confirm-target')).toContainText('כל הבית');
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await zone.click();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await all.click();
  await dialog.getByRole('button', { name: 'סגירה', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(sent).toEqual([]);
  await expect(rooms).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'התחל ניקיון חדש', exact: true })).toHaveCount(0);
  await expect(page.locator('[data-room-state="active"]')).toHaveCount(2);
  await expect(page.locator('.passes-button')).toHaveCount(0);
  await expect(wetness).toHaveValue('23');
  await publish({
    phase: 'paused',
    cleaningScope: 'zone',
    wetness: 12,
    live: {
      id: floor.id,
      activeRooms: [],
      activeZones: [
        [110, 72, 200, 200],
        [300, 100, 400, 200],
      ],
    },
  });
  await expect(zone).toHaveAttribute('aria-pressed', 'true');
  await expect(wetness).toHaveValue('12');
  await expect(page.locator('.active-zone')).toHaveCount(2);
  await expect(page.locator('[data-room-state="active"]')).toHaveCount(0);
  await page.reload();
  await expect(zone).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.active-zone')).toHaveCount(2);
  await publish({ cleaningScope: null });
  await expect(page.locator('.scope-options button[aria-pressed="true"]')).toHaveCount(0);
  await expect(page.locator('.active-zone')).toHaveCount(0);
  await publish({ cleaningScope: 'all' });
  await expect(all).toHaveAttribute('aria-pressed', 'true');
  await publish({ phase: 'docked', cleaningJob: false, workActive: false, canCancel: false, cleaningScope: null });
  await expect(all).toBeEnabled();
  await rooms.click();
  await expect(rooms).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.passes-button')).toBeVisible();
  expect(sent).toEqual([]);

  // A changed live job invalidates the dialog, not the active observation.
  const cleaning = {
    phase: 'cleaning',
    cleaningJob: true,
    workActive: true,
    canCancel: true,
    cleaningScope: 'rooms',
  } as const;
  const idle = {
    phase: 'docked',
    cleaningJob: false,
    workActive: false,
    canCancel: false,
    cleaningScope: null,
  } as const;
  await publish(cleaning);
  await zone.click();
  await publish({ cleaningScope: 'all' });
  await expect(confirm).toBeDisabled();
  await keep.click();
  expect(sent).toEqual([]);
  await publish(cleaning);
  await zone.click();
  await confirm.click();
  await expect.poll(() => sent.length).toBe(1);
  await expect(page.getByText('השואב עדיין לא אישר שהפעולה הסתיימה. בדקו את מצבו לפני שממשיכים.')).toBeVisible();
  await expect(rooms).toHaveAttribute('aria-pressed', 'true');
  await publish(idle);
  // Even if telemetry later becomes idle, an unverified receipt never changes the draft.
  await expect(rooms).toHaveAttribute('aria-pressed', 'true');
  await expect(zone).toHaveAttribute('aria-pressed', 'false');

  stopStatus = 'verified';
  await publish({ ...cleaning, phase: 'paused' });
  await zone.click();
  await confirm.click();
  await expect.poll(() => sent.length).toBe(2);
  // The current task remains visible until a new snapshot actually releases it.
  await expect(rooms).toHaveAttribute('aria-pressed', 'true');
  await expect(zone).toHaveAttribute('aria-pressed', 'false');
  await expect(zone).toBeEnabled(); // stop receipt handled, telemetry still active
  await publish(idle);
  await expect(zone).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'התחל ניקיון', exact: true })).toBeDisabled();
  expect(sent.map(body => body.command)).toEqual([{ kind: 'stop' }, { kind: 'stop' }]);
  expect(sent.every(body => body.interrupt === undefined)).toBe(true);

  // If the task finishes naturally while the dialog is open, no stop is sent.
  await publish(cleaning);
  await all.click();
  await publish(idle);
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(all).toHaveAttribute('aria-pressed', 'true');
  expect(sent).toHaveLength(2);
});

test('separate pass counts cycle like the passes button and start only a supported selection', async ({ page }) => {
  await page.goto('/');
  const panel = page.locator('section.controls');
  const separate = panel.getByRole('button', { name: 'סבבי שאיבה ושטיפה בנפרד', exact: true });
  const combined = panel.getByRole('button', { name: 'שאיבה ושטיפה', exact: true });
  await combined.click();
  await expect(separate).toHaveCount(0);
  await panel.getByRole('button', { name: 'שטיפה אחרי שאיבה', exact: true }).click();
  await panel.getByRole('button', { name: 'חדרים', exact: true }).click();
  const native = page.locator('.passes-button').first();
  await expect(native).toHaveAccessibleName('סבבים · ×1');
  await native.click();
  await expect(native).toHaveAccessibleName('סבבים · ×2');
  const hint = (await panel.locator('.room-pass-hint').boundingBox())!;
  const position = { split: (await separate.boundingBox())!, native: (await native.boundingBox())! };
  expect(position.native.x).toBeLessThan(hint.x);
  expect(position.native.y).toBeLessThan(hint.y + hint.height);
  expect(position.split.y).toBeGreaterThan(position.native.y + position.native.height);
  await separate.click();
  const counts = panel.locator('.independent-passes');
  await expect(counts.getByRole('combobox')).toHaveCount(0);
  const vacuum = counts.getByRole('button', { name: /^סבבי שאיבה · ×/ });
  const mop = counts.getByRole('button', { name: /^סבבי שטיפה · ×/ });
  const start = page.getByRole('button', { name: 'התחל ניקיון', exact: true });
  await expect(native).toBeDisabled();
  await expect(native).toHaveAccessibleName('סבבים · ×1');
  await expect(vacuum).toHaveAccessibleName('סבבי שאיבה · ×1');
  await expect(mop).toHaveAccessibleName('סבבי שטיפה · ×2');
  // No room is selected yet: the panel says what is missing instead of a blocked path.
  await expect(counts.getByRole('status')).toHaveText('בחרו את החדרים במפה לפי סדר הניקוי הרצוי.');
  await expect(page.getByText('סדר הניקיון המבוקש')).toHaveCount(0);
  await expect(page.getByText(/מנוע מתואם/)).toHaveCount(0);
  await expect(start).toBeDisabled();
  await page.getByRole('button', { name: 'סלון', exact: true }).click();
  await expect(counts.getByRole('status')).toHaveText('תצוגה מקדימה בלבד במצב הדגמה; אין הרצה בשלבים.');
  await expect(start).toBeDisabled();
  await mop.click();
  await expect(mop).toHaveAccessibleName('סבבי שטיפה · ×3');
  await expect(vacuum).toHaveAccessibleName('סבבי שאיבה · ×1');
  await mop.click();
  await expect(mop).toHaveAccessibleName('סבבי שטיפה · ×1');
  await vacuum.click();
  await vacuum.click();
  await expect(vacuum).toHaveAccessibleName('סבבי שאיבה · ×3');
  await vacuum.click();
  await expect(vacuum).toHaveAccessibleName('סבבי שאיבה · ×1');
  await mop.click();
  await expect(start).toBeDisabled();
  await panel.getByRole('button', { name: 'חזרה לסבבים הרגילים', exact: true }).click();
  await expect(vacuum).toHaveCount(0);
  await expect(mop).toHaveCount(0);
  await expect(start).toBeEnabled();
  await expect(native).toBeEnabled();
  await expect(native).toHaveAccessibleName('סבבים · ×1');
  await separate.click();
  await combined.click();
  await expect(separate).toHaveCount(0);
  await expect(mop).toHaveCount(0);
  await expect(native).toBeEnabled();
  await panel.getByRole('button', { name: 'שטיפה אחרי שאיבה', exact: true }).click();
  await expect(separate).toHaveAttribute('aria-expanded', 'false');
});

test('separate passes need no saved plan and say when coordination is not active on this PC', async ({ page }) => {
  const device = { id: '63fbe666-fc9f-45a2-beb5-03f2687ca6be', name: 'Fixture', model: 'fixture', firmware: '1' };
  const floor = { ...demoMaps.main, id: '5', revision: 'plain-map' };
  const snapshot: Snapshot = {
    ...emptySnapshot,
    connection: 'online',
    phase: 'docked',
    device,
    mode: 'sweepThenMop',
    modes: ['sweep', 'mop', 'both', 'sweepThenMop'],
    activeMap: floor.id,
    maps: [{ id: floor.id, name: floor.name, revision: floor.revision }],
    live: { id: floor.id, activeRooms: [] },
    deviceSettings: { customizedCleaning: false },
    freshness: { http: 'fresh', mqtt: 'fresh', geometryAt: Date.now(), progressAt: Date.now() },
  };
  const requests: string[] = [];
  page.on('request', request => requests.push(new URL(request.url()).pathname));
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      close() {}
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({ json: { csrf: 'fixture', devices: [device], snapshot } }),
  );
  await page.route('**/api/v1/maps/5?*', route => route.fulfill({ json: { ...floor, deviceId: device.id } }));
  await page.route('**/api/v1/commands', route => route.fulfill({ status: 500 }));
  await page.goto('/');
  await page.getByRole('button', { name: 'סבבי שאיבה ושטיפה בנפרד', exact: true }).click();
  const counts = page.locator('.independent-passes');
  await counts.getByRole('button', { name: 'סבבי שטיפה · ×2', exact: true }).click();
  await expect(counts.getByRole('status')).toHaveText(
    'מספר סבבים שונה לשאיבה ולשטיפה מופעל דרך התיאום המקומי, והתיאום אינו פעיל במחשב הזה.',
  );
  await expect(page.getByRole('region', { name: 'תוכניות שמורות' })).toHaveCount(0);
  await expect(page.getByText('תוכנית חדשה')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'התחל ניקיון', exact: true })).toBeDisabled();
  expect(requests.filter(path => path.includes('pass-presets') || path.endsWith('/commands'))).toEqual([]);
});

test('the dashboard submits whole-home and zone cleaning to the coordinated ledger', async ({ page }) => {
  const device = { id: '63fbe666-fc9f-45a2-beb5-03f2687ca6be', name: 'Fixture', model: 'fixture', firmware: '1' };
  const floor = { ...demoMaps.main, id: '5', revision: 'coordinated-map' };
  const snapshot = {
    ...emptySnapshot,
    connection: 'online',
    phase: 'docked',
    device,
    mode: 'sweepThenMop',
    modes: ['sweep', 'mop', 'both', 'sweepThenMop'],
    activeMap: floor.id,
    maps: [{ id: floor.id, name: floor.name, revision: floor.revision }],
    live: { id: floor.id, activeRooms: [] },
    workActive: false,
    coordinationArmed: true,
    coordinatedPlansAvailable: true,
    coordinatedPlansReady: true,
    coordinationUpdatedAt: Date.now(),
    deviceSettings: { customizedCleaning: false },
    freshness: { http: 'fresh', mqtt: 'fresh', geometryAt: Date.now(), progressAt: Date.now() },
  };
  const sent: { id: string; command: Record<string, unknown> }[] = [];
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      close() {}
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({ json: { csrf: 'fixture', devices: [device], snapshot } }),
  );
  await page.route('**/api/v1/maps/5?*', route => route.fulfill({ json: { ...floor, deviceId: device.id } }));
  await page.route('**/api/v1/commands', route => {
    const command = route.request().postDataJSON();
    sent.push(command);
    return route.fulfill({ json: { id: command.id, status: 'submitted' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'סבבי שאיבה ושטיפה בנפרד', exact: true }).click();
  await page.getByRole('button', { name: 'סבבי שטיפה · ×2', exact: true }).click();
  await expect(page.locator('.independent-passes').getByRole('status')).toHaveText(
    'הניקוי יתואם בין המחשבים המאושרים.',
  );
  const start = page.getByRole('button', { name: 'התחל ניקיון', exact: true });
  await start.click();
  await expect(page.getByText('התוכנית נשמרה ביומן הריצות וממתינה לביצוע.')).toBeVisible();
  expect(sent[0].command).toMatchObject({
    kind: 'coordinatedClean',
    floor: '5',
    plan: { id: sent[0].id, format: 3, mode: 'sweepThenMop', target: { scope: 'all' }, sweepPasses: 1, mopPasses: 3 },
  });
  await page.getByRole('button', { name: 'אזור', exact: true }).click();
  const canvas = (await page.locator('.map-canvas').boundingBox())!;
  await page.mouse.move(canvas.x + canvas.width * 0.35, canvas.y + canvas.height * 0.35);
  await page.mouse.down();
  await page.mouse.move(canvas.x + canvas.width * 0.47, canvas.y + canvas.height * 0.47, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator('.selected-zone')).toHaveCount(1);
  await start.click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1].command).toMatchObject({
    kind: 'coordinatedClean',
    floor: '5',
    plan: { id: sent[1].id, target: { scope: 'zone', zones: [expect.arrayContaining([expect.any(Number)])] } },
  });
  // A fresh page: coordination status ages while the zone is drawn.
  snapshot.coordinationUpdatedAt = Date.now();
  await page.reload();
  await page.getByRole('button', { name: 'סבבי שאיבה ושטיפה בנפרד', exact: true }).click();
  await page.getByRole('button', { name: 'סבבי שטיפה · ×2', exact: true }).click();
  await page.getByRole('button', { name: 'חדרים', exact: true }).click();
  await expect(page.locator('.independent-passes').getByRole('status')).toHaveText(
    'בחרו את החדרים במפה לפי סדר הניקוי הרצוי.',
  );
  await expect(start).toBeDisabled();
  await page.getByRole('button', { name: 'Living room', exact: true }).click();
  await page.getByRole('button', { name: 'Dining room', exact: true }).click();
  await expect(page.locator('.independent-passes').getByRole('status')).toHaveText(
    'הניקוי יתואם בין המחשבים המאושרים.',
  );
  await start.click();
  await expect.poll(() => sent.length).toBe(3);
  expect(sent[2].command).toMatchObject({
    kind: 'coordinatedClean',
    floor: '5',
    plan: { id: sent[2].id, sweepPasses: 1, mopPasses: 3, target: { scope: 'rooms', rooms: [1, 3] } },
  });
  expect(sent.every(item => item.command.kind === 'coordinatedClean')).toBe(true);
  snapshot.deviceSettings = { customizedCleaning: true };
  await page.reload();
  await page.getByRole('button', { name: 'סבבי שאיבה ושטיפה בנפרד', exact: true }).click();
  await expect(page.getByText('כדי להריץ סבבים נפרדים כבו את ״ניקיון מותאם לחדרים״ בהגדרות השואב.')).toBeVisible();
  await expect(start).toBeDisabled();
  await page.getByRole('button', { name: 'חזרה לסבבים הרגילים', exact: true }).click();
  snapshot.deviceSettings = { customizedCleaning: false };
  snapshot.coordinationUpdatedAt = Date.now() - 30_000;
  await page.reload();
  await expect(start).toBeEnabled();
  await expect(page.getByText('ממתין לעדכון מיומן הריצות.')).toHaveCount(0);
  expect(sent).toHaveLength(3);
  snapshot.coordinationUpdatedAt = Date.now();
  snapshot.coordinatedPlansReady = false;
  await page.reload();
  await expect(start).toBeEnabled();
  await page.getByRole('button', { name: 'סבבי שאיבה ושטיפה בנפרד', exact: true }).click();
  await expect(start).toBeDisabled();
  await expect(page.getByText('נדרש מחשב מורשה, מעודכן וזמין כדי להריץ את התוכנית בתיאום.')).toBeVisible();
  await page.getByRole('button', { name: 'חזרה לסבבים הרגילים', exact: true }).click();
  await expect(start).toBeEnabled();
  snapshot.coordinatedPlansAvailable = false;
  snapshot.coordinatedPlansReady = true;
  snapshot.coordinationUpdatedAt = Date.now();
  await page.reload();
  await expect(start).toBeEnabled();
  expect(sent).toHaveLength(3);
  await start.click();
  await expect.poll(() => sent.length).toBe(4);
  expect(sent[3].command).toEqual({ kind: 'start' });
});

test('a controller can request pause during review and another session sees the pending intent', async ({ page }) => {
  const device = { id: '63fbe666-fc9f-45a2-beb5-03f2687ca6be', name: 'Fixture', model: 'fixture', firmware: '1' };
  const run = 'd06e1749-fb23-49e5-ac77-2cb748bf0d75';
  const sharedRun: NonNullable<typeof emptySnapshot.sharedRun> = {
    id: run,
    state: 'review',
    stage: 0,
    total: 2,
    controlPaused: false,
    durableControl: true,
    stationPending: true,
  };
  const sent: unknown[] = [];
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
          coordinationArmed: true,
          coordinationUpdatedAt: Date.now(),
          sharedRun,
        },
      },
    }),
  );
  await page.route('**/api/v1/commands', route => {
    const { id, command } = route.request().postDataJSON();
    sent.push(command);
    return route.fulfill({ json: { id, status: 'accepted' } });
  });
  await page.goto('/');
  await expect(page.getByText('הניקוי הסתיים. ממתין לאימות ריקון האבק לפני הסבב הבא.')).toBeVisible();
  await page.getByRole('button', { name: 'השהה ניקיון', exact: true }).first().click();
  await expect(page.getByText('הבקשה נשמרה ביומן הריצות.')).toBeVisible();
  expect(sent).toEqual([{ kind: 'coordinatedPause', run }]);
  sharedRun.controlPaused = true;
  sharedRun.controlIntent = { revision: 1, action: 'pause', status: 'pending' };
  await page.reload();
  await expect(page.getByText('השהיה התבקשה. ממתינים לאימות בשואב או לגבול שבין השלבים.')).toBeVisible();
  await page.getByRole('button', { name: 'המשך ניקיון', exact: true }).first().click();
  await expect
    .poll(() => sent)
    .toEqual([
      { kind: 'coordinatedPause', run },
      { kind: 'coordinatedResume', run },
    ]);
  await page.getByRole('button', { name: 'עצירה וביטול', exact: true }).first().click();
  await expect(page.getByText('בקשת העצירה נשמרה ביומן. ממתינים לאימות שהשואב הפסיק לנקות.')).toBeVisible();
  expect(sent[2]).toEqual({ kind: 'coordinatedStop', run });
  sharedRun.stationPending = false;
  sharedRun.startUnconfirmed = true;
  await page.reload();
  await expect(page.getByText('טרם זוהה ניקוי ששייך לשלב הזה. אפשר עדיין לבקש עצירה.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'עצירה וביטול', exact: true }).first()).toBeEnabled();
});

test('a refusal from the HomeHub gateway says why the action is unavailable', async ({ page }) => {
  const device = { id: 'refused-robot', name: 'Robot', model: 'test-model', firmware: '1.0' };
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      close() {}
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'test-only',
        devices: [device],
        snapshot: { ...emptySnapshot, device, connection: 'online', phase: 'docked' },
      },
    }),
  );
  await page.route('**/api/v1/commands', route =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 403, json: { error: 'Forbidden', reason: 'viewOnly' } })
      : route.fulfill({ json: [] }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'התחל ניקיון' }).click();
  await expect(page.locator('.dreame-notices .operation-toast')).toContainText('החשבון מוגדר לצפייה בלבד.');
});

test('a view-only account sees the robot with its controls disabled and sends nothing', async ({ page }) => {
  const device = { id: 'viewed-robot', name: 'Robot', model: 'test-model', firmware: '1.0' };
  const writes: string[] = [];
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    window.EventSource = class {
      close() {}
    } as unknown as typeof EventSource;
  });
  page.on('request', request => {
    if (request.method() !== 'GET') writes.push(request.url());
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'test-only',
        devices: [device],
        snapshot: { ...emptySnapshot, device, connection: 'online', phase: 'docked' },
      },
    }),
  );
  // The gateway adds this mark to every mounted page.
  await page.route(
    url => url.pathname === '/',
    async route => {
      const response = await route.fetch();
      const body = (await response.text()).replace(
        '</head>',
        '<meta name="homehub-gateway-role" content="view"></head>',
      );
      await route.fulfill({ response, body });
    },
  );
  await page.goto('/');
  await expect(page.getByText('החשבון מוגדר לצפייה בלבד.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'התחל ניקיון' })).toBeDisabled();
  expect(writes).toEqual([]);
});

test('only the visible robot map requests faster position updates', async ({ page }) => {
  const device = { id: 'de091805-b2cd-4776-95e2-43c00abef5fa', name: 'Robot', model: 'fixture', firmware: '1' };
  const floor = { ...demoMaps.main, id: '1', revision: 'a' };
  const snapshot: Snapshot = {
    ...emptySnapshot,
    connection: 'online',
    phase: 'cleaning',
    device,
    runtimeGeneration: 'cd021805-b2cd-4776-95e2-43c00abef5fa',
    activeMap: floor.id,
    maps: [{ id: floor.id, name: floor.name, revision: floor.revision }],
  };
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    let visible = true;
    Object.defineProperty(document, 'visibilityState', { get: () => (visible ? 'visible' : 'hidden') });
    window.addEventListener('fixture-visibility', () => {
      visible = !visible;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    window.EventSource = class {
      constructor(url: string) {
        document.documentElement.dataset.mapPose = new URL(url, location.href).searchParams.get('mapPose') ?? 'off';
      }
      close() {}
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({ json: { csrf: 'fixture', devices: [device], snapshot } }),
  );
  await page.route('**/api/v1/maps/1?*', route => route.fulfill({ json: { ...floor, deviceId: device.id } }));
  const root = page.locator('html');
  await page.goto('/');
  await expect(root).toHaveAttribute('data-map-pose', '1');
  const toggle = () => page.evaluate(() => window.dispatchEvent(new Event('fixture-visibility')));
  await toggle();
  await expect(root).toHaveAttribute('data-map-pose', 'off');
  await toggle();
  await expect(root).toHaveAttribute('data-map-pose', '1');
  await page.getByRole('button', { name: 'הגדרות', exact: true }).click();
  await expect(root).toHaveAttribute('data-map-pose', 'off');
});
