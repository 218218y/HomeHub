import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import type { Frame, Page } from '@playwright/test';
import { demoMaps } from '../../apps/web/src/demo';
import { emptySnapshot } from '../../packages/api-contracts';
import type { NativeShortcutDetail, SavedLivingKitchen, Snapshot } from '../../packages/api-contracts';

export const device = { id: 'test-robot', name: 'Test robot', model: 'L20', firmware: 'test' };

export async function mockBridge(page: Page, snapshot: Partial<Snapshot> = {}, engineVersion?: string) {
  await page.addInitScript(() => {
    localStorage.setItem('dreame.mode', 'live');
    localStorage.setItem('dreame.lang', 'en');
    window.EventSource = class {
      onmessage?: (event: MessageEvent) => void;
      forward = (event: Event) => this.onmessage?.(event as MessageEvent);
      constructor() {
        window.addEventListener('mock-drive-snapshot', this.forward);
      }
      close() {
        window.removeEventListener('mock-drive-snapshot', this.forward);
      }
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/v1/session', route =>
    route.fulfill({
      json: {
        csrf: 'test',
        engineVersion,
        devices: [device],
        snapshot: { ...emptySnapshot, connection: 'online', phase: 'docked', device, ...snapshot },
      },
    }),
  );
}

/** The gateway serves the application under this path, and takes the path off before it asks for a file. */
export const serveMount = (page: Page) =>
  page.route('**/apps/dreame/assets/**', route =>
    route.continue({ url: route.request().url().replace('/apps/dreame/', '/') }),
  );

/** Where a person opens the application: its own address, or the cloud site, which frames it. */
export const sites = {
  'on the home computer': async (page: Page) => {
    await page.goto('/');
    return page.mainFrame();
  },
  // The page that holds the frame has another origin, and the frame has the sandbox and the permissions of the real site.
  // A real server answers, because a browser keeps a page of an unknown network away from local addresses.
  'in the frame of the cloud site': async (page: Page) => {
    const cloudPage = await readFile(new URL('../../../../cloud-web/index.html', import.meta.url), 'utf8');
    const sandbox = /<iframe id="gateway"[^>]* sandbox="([^"]+)"/.exec(cloudPage)![1]!;
    const siteCode = await readFile(new URL('../../../../cloud-web/site.js', import.meta.url), 'utf8');
    const permitted = /\['microphone',[^\]]+\]/.exec(siteCode)![0].match(/[a-z-]+/g)!;
    const application = test.info().project.use.baseURL!;
    const allow = permitted.map(feature => `${feature} ${application}`).join('; ');
    const server = createServer((_, response) =>
      response
        .writeHead(200, { 'Content-Type': 'text/html', Connection: 'close' })
        .end(`<iframe src="${application}" sandbox="${sandbox}" allow="${allow}" width="1380" height="880"></iframe>`),
    );
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    await page.goto(`http://localhost:${(server.address() as AddressInfo).port}/`);
    server.close();
    return (await (await page.locator('iframe').elementHandle())!.contentFrame())!;
  },
} satisfies Record<string, (page: Page) => Promise<Frame>>;

/** Answers the question that the page itself asks. A native confirm() is never answered here. */
export async function answerQuestion(page: Page | Frame, question: string, answer: 'Confirm' | 'Cancel') {
  const dialog = page.getByRole('dialog', { name: 'Confirm action' });
  await expect(dialog.getByText(question)).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await dialog.getByRole('button', { name: answer, exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

// The full shortcut screen is opened from the cleaning shortcuts section.
export async function openShortcutEditor(page: Page | Frame) {
  await page.getByRole('button', { name: 'Cleaning shortcuts' }).click();
  await page.getByRole('button', { name: 'Edit shortcuts' }).click();
  return page.getByRole('dialog', { name: 'Native Dreame shortcuts' });
}

// Every start is approved in its own dialog.
export const approval = (page: Page) => page.getByRole('dialog', { name: 'Start this shortcut?' });

export async function startShortcut(page: Page, button = 'Start') {
  await page.getByRole('button', { name: 'Start shortcut', exact: true }).click();
  await approval(page).getByRole('button', { name: button, exact: true }).click();
}

// Tests of individual settings explicitly open all available groups. The
// dedicated group-navigation test below exercises the default compact view.
export async function expandRobotSettings(page: Page | Frame) {
  // All callers use a connected mock robot. Wait for its session before checking
  // optional capabilities; never select an arbitrary copy of a duplicated panel.
  await expect(page.locator('.voice-settings-column > .voice-settings')).toHaveCount(1);
  const panel = page.getByRole('region', { name: 'Robot settings', exact: true });
  await expect(panel).toHaveCount(1);
  const expand = panel.getByRole('button', { name: 'Expand all settings', exact: true });
  if ((await expand.isVisible()) && (await expand.isEnabled())) await expand.click();
}

// The private shortcut whose exclusion zone a cloud shortcut can clean around.
export async function zoneFixture(
  page: Page,
  options: {
    supported?: boolean;
    rejectStart?: boolean;
    failedPreparation?: boolean;
    lostStart?: boolean;
    noGo?: [number, number, number, number][];
    plans?: 'error' | 'none';
    remembered?: { enabled: boolean; plan?: string };
    snapshot?: Partial<Snapshot>;
  } = {},
) {
  const floor = { id: '7', name: 'Main floor', revision: 'native-map' };
  let revision = floor.revision;
  const base: Snapshot = {
    ...emptySnapshot,
    connection: 'online',
    phase: 'docked',
    device,
    activeMap: floor.id,
    maps: [floor],
    coordinationArmed: true,
    mapHoldReady: true,
    ...(options.supported === false ? {} : { mapHoldRelease: true, shortcutProtocol: 2 }),
    coordinationUpdatedAt: Date.now(),
    ...options.snapshot,
  };
  await mockBridge(page, base);
  await page.route('**/api/v1/maps/7?*', route =>
    route.fulfill({
      json: {
        ...demoMaps.main,
        id: floor.id,
        revision,
        deviceId: device.id,
        noGo: options.noGo ?? [],
      },
    }),
  );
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
  await page.route('**/api/v1/devices/test-robot/maps/7/exclusion-plans', route =>
    options.plans === 'error'
      ? route.fulfill({ status: 500, json: { error: 'unavailable' } })
      : route.fulfill({ json: options.plans === 'none' ? [] : [zone] }),
  );
  if (options.remembered)
    await page.addInitScript(
      value => localStorage.setItem('dreame.nativeZone.test-robot', JSON.stringify(value)),
      options.remembered,
    );
  const detail: NativeShortcutDetail = {
    shortcut: { id: 32, name: 'Kitchen', activity: 'idle' },
    mapId: floor.id,
    revision: 'a'.repeat(64),
    startSupported: true,
    tasks: [[{ roomId: 2, mode: 'both', passes: 1, suction: 'turbo', wetness: 22, route: 'standard' }]],
  };
  await page.route('**/api/v1/devices/test-robot/native-shortcuts', route =>
    route.fulfill({
      json: {
        status: 'online',
        shortcuts: [detail.shortcut],
        startBlocked: false,
        writeSupported: true,
        catalogueRevision: 'b'.repeat(64),
      },
    }),
  );
  await page.route('**/api/v1/devices/test-robot/native-shortcuts/32', route => route.fulfill({ json: detail }));
  const sent: Record<string, unknown>[] = [];
  const ids: string[] = [];
  await page.route('**/api/v1/commands', route => {
    const { id, command } = route.request().postDataJSON();
    sent.push(command);
    ids.push(id);
    if (options.lostStart && command.kind === 'startNativeShortcut') return route.abort('connectionreset');
    if (options.rejectStart && command.kind === 'startNativeShortcut')
      return route.fulfill({
        status: 409,
        headers: { 'X-HomeHub-Dispatch': 'none' },
        json: { reason: 'mapHoldConflict' },
      });
    if (options.failedPreparation && command.kind === 'startNativeShortcut')
      return route.fulfill({ status: 422, json: { reason: 'nativeStartCheckFailed' } });
    return route.fulfill({ json: { id, status: command.mapOnly ? 'submitted' : 'accepted' } });
  });
  // The hold is published under the id of the request that made it, unless a test says otherwise.
  const publishHeld = (
    held: boolean,
    run = ids[0]!,
    hold: Partial<NonNullable<Snapshot['sharedRun']>> = { forShortcut: true },
    patch: Partial<Snapshot> = {},
  ) => {
    revision = held ? 'native-map-held' : floor.revision;
    return page.evaluate(
      next =>
        window.dispatchEvent(
          new MessageEvent('mock-drive-snapshot', {
            data: JSON.stringify({ ...next, coordinationUpdatedAt: Date.now() }),
          }),
        ),
      {
        ...base,
        ...patch,
        maps: [{ ...floor, revision }],
        exclusionBusy: false,
        workActive: false,
        sharedRun: {
          id: run,
          state: 'review',
          stage: 0,
          total: 1,
          controlPaused: false,
          mapHold: 'held',
          nativeHoldControl: true,
          mapHeld: true,
          ...hold,
        },
      } satisfies Snapshot,
    );
  };
  const publishFree = () =>
    page.evaluate(
      next =>
        window.dispatchEvent(
          new MessageEvent('mock-drive-snapshot', {
            data: JSON.stringify({ ...next, coordinationUpdatedAt: Date.now() }),
          }),
        ),
      { ...base, sharedRun: null },
    );
  const open = async () => {
    await page.goto('/');
    const dialog = await openShortcutEditor(page);
    await dialog.getByRole('button', { name: 'Kitchen', exact: true }).click();
    return dialog;
  };
  const publish = (patch: Partial<Snapshot>) =>
    page.evaluate(
      next =>
        window.dispatchEvent(
          new MessageEvent('mock-drive-snapshot', {
            data: JSON.stringify({ ...next, coordinationUpdatedAt: Date.now() }),
          }),
        ),
      { ...base, ...patch },
    );
  return { detail, floor, sent, ids, publishHeld, publishFree, publish, open, zone };
}

export const plainStart = (detail: NativeShortcutDetail, floor: { id: string; revision: string }) => [
  {
    kind: 'startNativeShortcut',
    shortcutId: 32,
    mapId: floor.id,
    mapRevision: floor.revision,
    revision: detail.revision,
  },
];
