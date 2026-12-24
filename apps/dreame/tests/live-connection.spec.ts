import { expect, test } from '@playwright/test';
import { demoMaps } from '../apps/web/src/demo';
import { emptySnapshot } from '../packages/api-contracts';
import type { Snapshot } from '../packages/api-contracts';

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
