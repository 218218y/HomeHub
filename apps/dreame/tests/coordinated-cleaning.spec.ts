import { expect, test } from '@playwright/test';
import { settledBox } from './support/settled';
import { demoMaps } from '../apps/web/src/demo';
import { emptySnapshot } from '../packages/api-contracts';
import type { Command, Snapshot } from '../packages/api-contracts';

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
  expect(sent[0]!.command).toMatchObject({
    kind: 'coordinatedClean',
    floor: '5',
    plan: { id: sent[0]!.id, format: 3, mode: 'sweepThenMop', target: { scope: 'all' }, sweepPasses: 1, mopPasses: 3 },
  });
  await page.getByRole('button', { name: 'אזור', exact: true }).click();
  const canvas = await settledBox(page.locator('.map-canvas'));
  await page.mouse.move(canvas.x + canvas.width * 0.35, canvas.y + canvas.height * 0.35);
  await page.mouse.down();
  await page.mouse.move(canvas.x + canvas.width * 0.47, canvas.y + canvas.height * 0.47, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator('.selected-zone')).toHaveCount(1);
  await start.click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]!.command).toMatchObject({
    kind: 'coordinatedClean',
    floor: '5',
    plan: { id: sent[1]!.id, target: { scope: 'zone', zones: [expect.arrayContaining([expect.any(Number)])] } },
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
  expect(sent[2]!.command).toMatchObject({
    kind: 'coordinatedClean',
    floor: '5',
    plan: { id: sent[2]!.id, sweepPasses: 1, mopPasses: 3, target: { scope: 'rooms', rooms: [1, 3] } },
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
  expect(sent[3]!.command).toEqual({ kind: 'start' });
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
