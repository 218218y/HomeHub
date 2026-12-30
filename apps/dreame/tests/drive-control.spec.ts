import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { demoMaps } from '../apps/web/src/demo';
import { emptySnapshot } from '../packages/api-contracts';
import type { Snapshot } from '../packages/api-contracts';
import { device, mockBridge } from './support/dreame-page';

test('manual drive starts on a held key only and terminates when the document loses focus', async ({ page }) => {
  await mockBridge(page, { phase: 'idle' });
  const commands: string[] = [];
  await page.route('**/api/v1/drive', route => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { available: true, stopUncertain: commands.includes('stop') } });
    }
    const command = route.request().postDataJSON();
    commands.push(command.action);
    if (command.action === 'hold') {
      expect(command.direction).toBe('left');
      expect(command.sequence).toBeGreaterThan(0);
    }
    return route.fulfill({
      json:
        command.action === 'arm'
          ? { lease: 'fixture' }
          : command.action === 'stop'
            ? { state: 'uncertain' }
            : { accepted: true },
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Manual drive' }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  expect(commands).toEqual([]);
  await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
  await page.keyboard.down('ArrowLeft');
  await expect.poll(() => commands.includes('hold')).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await page.keyboard.up('ArrowLeft');
  await expect(dialog.getByRole('alert')).toHaveText(
    'Stop could not be verified. Check the robot. Driving and other motion commands are blocked while the stop is uncertain.',
  );
  expect(commands.filter(action => action === 'stop')).toHaveLength(1);
  expect(commands.at(-1)).toBe('stop');
  await page.reload();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Manual drive' }).click();
  await expect(dialog.getByRole('button', { name: 'Turn left' })).toBeDisabled();
  expect(commands.filter(action => action === 'arm')).toHaveLength(1);
});

test('manual drive owns initial focus on every opening, without issuing a motion command', async ({ page }) => {
  await mockBridge(page, { phase: 'idle' });
  const actions: string[] = [];
  await page.route('**/api/v1/drive', route => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { available: true, reverseAvailable: true, stopUncertain: false } });
    }
    actions.push(route.request().postDataJSON().action);
    return route.fulfill({ json: { accepted: true } });
  });
  await page.goto('/');
  const launcher = page.getByRole('button', { name: 'Manual drive', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  const pad = dialog.getByRole('group', { name: 'Manual drive' });
  for (const section of ['dashboard', 'settings']) {
    if (section === 'settings') await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await launcher.click();
    await expect(pad).toBeFocused();
    await expect(dialog.locator('.drive-status')).toHaveText('Ready');
    // A user may deliberately leave the pad; an arrow outside it must not drive.
    const close = dialog.getByRole('button', { name: 'Close', exact: true });
    await close.focus();
    await page.keyboard.press('ArrowUp');
    await expect(close).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(launcher).toBeFocused();
    expect(actions).toEqual([]);
  }
});

test('qualified reverse uses the down arrow and the pointer, rests on release and stops on request', async ({
  page,
}) => {
  await mockBridge(page, { phase: 'idle' });
  const actions: string[] = [];
  await page.route('**/api/v1/drive', route => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { available: true, reverseAvailable: true, stopUncertain: false } });
    }
    const command = route.request().postDataJSON();
    actions.push(command.action);
    if (command.action === 'hold') expect(command.direction).toBe('reverse');
    return route.fulfill({
      json:
        command.action === 'arm'
          ? { lease: 'fixture' }
          : command.action === 'stop'
            ? { state: 'stopAcknowledged' }
            : { accepted: true },
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Manual drive' }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
  await page.keyboard.down('ArrowDown');
  await expect(dialog.locator('.drive-status')).toHaveText('Sending direction…');
  await page.keyboard.up('ArrowDown');
  await expect(dialog.locator('.drive-status')).toContainText('Standing still.');

  // The same lease goes on: no second arm, and no stop between the two movements.
  await dialog.getByRole('button', { name: 'Reverse' }).hover();
  await page.mouse.down();
  await expect(dialog.locator('.drive-status')).toHaveText('Sending direction…');
  await page.mouse.up();
  await expect(dialog.locator('.drive-status')).toContainText('Standing still.');
  await dialog.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(dialog.locator('.drive-status')).toHaveText('The stop command was acknowledged.');
  expect(actions.filter(action => action !== 'hold' && action !== 'rest')).toEqual(['arm', 'stop']);
  expect(actions.at(-1)).toBe('stop');
});

test('a short touch is one gentle step, a long press goes on at full speed, and rest ends by itself', async ({
  page,
}) => {
  await page.clock.install();
  await mockBridge(page, { phase: 'idle' });
  const sent: string[] = [];
  let armed!: () => void;
  const arming = new Promise<void>(resolve => {
    armed = resolve;
  });
  await page.route('**/api/v1/drive', async route => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { available: true, reverseAvailable: true, stopUncertain: false } });
    const { action, direction, pace } = route.request().postDataJSON();
    const name = action === 'hold' ? `${direction}:${pace}` : action;
    if (sent.at(-1) !== name) sent.push(name);
    if (action === 'arm') await arming;
    return route.fulfill({
      json:
        action === 'arm'
          ? { lease: 'fixture' }
          : action === 'stop'
            ? { state: 'stopAcknowledged' }
            : { accepted: true },
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
  // Released before the permission arrived: the touch is still carried out, once.
  await page.keyboard.press('ArrowLeft');
  await expect.poll(() => sent).toEqual(['arm']);
  armed();
  await expect.poll(() => sent).toEqual(['arm', 'left:gentle', 'rest']);
  await expect(dialog.locator('.drive-status')).toContainText('Standing still.');

  await page.keyboard.down('ArrowUp');
  await expect.poll(() => sent.includes('forward:full')).toBe(true);
  await page.keyboard.up('ArrowUp');
  await expect(dialog.locator('.drive-status')).toContainText('Standing still.');
  expect(sent).toEqual(['arm', 'left:gentle', 'rest', 'forward:gentle', 'forward:full', 'rest']);

  await page.clock.fastForward(21_000);
  await expect(dialog.locator('.drive-status')).toHaveText('The stop command was acknowledged.');
  expect(sent.at(-1)).toBe('stop');
});

test('an arrow to the side bends the drive ahead, and the robot drives on when it is released', async ({ page }) => {
  await mockBridge(page, { phase: 'idle' });
  const sent: string[] = [];
  let answer = Promise.resolve();
  await page.route('**/api/v1/drive', async route => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { available: true, reverseAvailable: true, stopUncertain: false } });
    const { action, direction, pace, steer } = route.request().postDataJSON();
    const name =
      action === 'hold' ? `${direction}:${pace}${steer ? `+${steer.side}:${steer.pace}` : ''}` : (action as string);
    if (sent.at(-1) !== name) sent.push(name);
    if (action === 'hold') await answer;
    return route.fulfill({
      json:
        action === 'arm'
          ? { lease: 'fixture' }
          : action === 'stop'
            ? { state: 'stopAcknowledged' }
            : { accepted: true },
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
  await page.keyboard.down('ArrowUp');
  await expect.poll(() => sent.at(-1)).toBe('forward:full');

  // A short touch while a request is on its way: it is still sent, once, and then straight on.
  let release!: () => void;
  answer = new Promise<void>(resolve => (release = resolve));
  await page.waitForTimeout(250);
  await page.keyboard.press('ArrowLeft');
  answer = Promise.resolve();
  release();
  await expect.poll(() => sent.slice(3)).toEqual(['forward:full+left:gentle', 'forward:full']);

  // Held, the bend grows. Without the arrow ahead it is a turn on the spot, and with it the drive goes on.
  await page.keyboard.down('ArrowRight');
  await expect.poll(() => sent.at(-1)).toBe('forward:full+right:full');
  const ahead = dialog.getByRole('button', { name: 'Forward' });
  await expect(ahead).toHaveAttribute('data-held', 'true');
  await expect(dialog.getByRole('button', { name: 'Turn right' })).toHaveAttribute('data-held', 'true');
  await page.keyboard.up('ArrowUp');
  await expect.poll(() => sent.at(-1)).toBe('right:full');
  await page.keyboard.up('ArrowRight');
  await expect.poll(() => sent.at(-1)).toBe('rest');
  expect(sent.filter(name => name === 'rest' || name === 'stop' || name === 'arm')).toEqual(['arm', 'rest']);

  // Two fingers on the arrows of the window do the same.
  const touch = (name: string, type: string, pointerId: number) =>
    dialog.getByRole('button', { name }).dispatchEvent(type, {
      pointerId,
      pointerType: 'touch',
      isPrimary: pointerId === 11,
      button: 0,
      bubbles: true,
    });
  await page.evaluate(() => {
    Element.prototype.setPointerCapture = () => {}; // There is no real finger to capture.
  });
  await touch('Reverse', 'pointerdown', 11);
  await touch('Turn left', 'pointerdown', 12);
  await expect.poll(() => sent.at(-1)).toBe('reverse:full+left:full');
  await touch('Turn left', 'pointerup', 12);
  await expect.poll(() => sent.at(-1)).toBe('reverse:full');
  await touch('Reverse', 'pointerup', 11);
  await expect.poll(() => sent.at(-1)).toBe('rest');
});

test('reverse is disabled by default and never sends a turn-around command', async ({ page }) => {
  await mockBridge(page, { phase: 'idle' });
  const actions: string[] = [];
  await page.route('**/api/v1/drive', route => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { available: true, reverseAvailable: false, stopUncertain: false } });
    actions.push(route.request().postDataJSON().action);
    return route.fulfill({ json: { accepted: true } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
  await expect(dialog.getByRole('button', { name: 'Reverse' })).toBeDisabled();
  await page.keyboard.down('ArrowDown');
  await page.keyboard.up('ArrowDown');
  expect(actions).toEqual([]);
  await expect(dialog.getByText('Reverse is not yet verified on this model and is disabled.')).toBeVisible();
});

test('direction switches on one lease even while the previous heartbeat is in flight', async ({ page }) => {
  await mockBridge(page, { phase: 'idle' });
  const actions: string[] = [];
  let unblock!: () => void;
  const first = new Promise<void>(resolve => {
    unblock = resolve;
  });
  let lastSequence = 0;
  await page.route('**/api/v1/drive', async route => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { available: true, reverseAvailable: true, stopUncertain: false } });
    const command = route.request().postDataJSON();
    if (command.action === 'hold') {
      expect(command.lease).toBe('fixture');
      expect(command.sequence).toBe(++lastSequence);
      actions.push(`hold:${command.direction}`);
      if (lastSequence === 1) await first;
    } else actions.push(command.action);
    return route.fulfill({
      json:
        command.action === 'arm'
          ? { lease: 'fixture' }
          : command.action === 'stop'
            ? { state: 'stopAcknowledged' }
            : { accepted: true },
    });
  });
  try {
    await page.goto('/');
    await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Manual drive' });
    await page.keyboard.down('ArrowUp');
    await expect.poll(() => actions).toEqual(['arm', 'hold:forward']);
    await page.keyboard.down('ArrowLeft');
    await page.keyboard.down('ArrowRight');
    await page.keyboard.up('ArrowUp');
    await page.keyboard.up('ArrowLeft');
    expect(actions).toEqual(['arm', 'hold:forward']);
    unblock();
    await expect.poll(() => actions.includes('hold:right')).toBe(true);
    expect(actions).not.toContain('hold:left');
    expect(actions.filter(action => action === 'arm')).toHaveLength(1);
    expect(actions).not.toContain('stop');
    await expect(dialog.getByRole('button', { name: 'Turn right' })).toHaveAttribute('data-held', 'true');
    await page.keyboard.down('ArrowDown');
    await page.keyboard.up('ArrowRight');
    await expect.poll(() => actions.includes('hold:reverse')).toBe(true);
    await page.keyboard.up('ArrowDown');
    await expect.poll(() => actions.includes('rest')).toBe(true);
    await page.keyboard.press('Space');
    await expect(dialog.locator('.drive-status')).toHaveText('The stop command was acknowledged.');
    expect(actions.filter(action => action === 'stop')).toHaveLength(1);
    expect(actions.at(-1)).toBe('stop');
  } finally {
    unblock();
  }
});

for (const stopState of ['stopAcknowledged', 'uncertain']) {
  test(`a held next direction waits for the previous stop (${stopState})`, async ({ page }) => {
    await mockBridge(page, { phase: 'idle' });
    let arms = 0;
    let stopRequested = false;
    let stopReplied = false;
    let rightHeld = false;
    let reply!: () => void;
    const stopping = new Promise<void>(resolve => {
      reply = resolve;
    });
    await page.route('**/api/v1/drive', async route => {
      if (route.request().method() === 'GET') {
        return route.fulfill({ json: { available: true, stopUncertain: false } });
      }
      const command = route.request().postDataJSON();
      if (command.action === 'arm') {
        if (++arms > 1) expect(stopReplied).toBe(true);
        return route.fulfill({ json: { lease: `fixture-${arms}` } });
      }
      if (command.action === 'stop') {
        stopRequested = true;
        await stopping;
        stopReplied = true;
        return route.fulfill({ json: { state: stopState } });
      }
      if (command.direction === 'right') rightHeld = true;
      return route.fulfill({ json: { accepted: true } });
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Manual drive' }).click();
    const dialog = page.getByRole('dialog', { name: 'Manual drive' });
    await page.keyboard.down('ArrowLeft');
    await expect(dialog.locator('.drive-status')).toHaveText('Sending direction…');
    await page.keyboard.up('ArrowLeft');
    await page.keyboard.press('Space');
    await expect.poll(() => stopRequested).toBe(true);
    await page.keyboard.down('ArrowRight');
    expect(arms).toBe(1);
    reply();
    if (stopState === 'stopAcknowledged') {
      await expect.poll(() => rightHeld).toBe(true);
      expect(arms).toBe(2);
    } else {
      await expect(dialog.getByRole('alert')).toHaveText(/Stop could not be verified/);
      expect(arms).toBe(1);
      expect(rightHeld).toBe(false);
    }
    await page.keyboard.up('ArrowRight');
  });
}

test('releasing during arm serializes cleanup before a new direction, even across navigation', async ({ page }) => {
  await mockBridge(page, { phase: 'idle' });
  const actions: string[] = [];
  let armReply!: () => void;
  let stopReply!: () => void;
  const firstArm = new Promise<void>(resolve => {
    armReply = resolve;
  });
  const firstStop = new Promise<void>(resolve => {
    stopReply = resolve;
  });
  let arms = 0;
  await page.route('**/api/v1/drive', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { available: true, stopUncertain: false } });
    const command = route.request().postDataJSON();
    actions.push(command.action === 'hold' ? `hold:${command.direction}` : command.action);
    if (command.action === 'arm') {
      const arm = ++arms;
      if (arm === 1) await firstArm;
      return route.fulfill({ json: { lease: `lease-${arm}` } });
    }
    if (command.action === 'stop') {
      if (command.lease === 'lease-1') await firstStop;
      return route.fulfill({ json: { state: 'stopAcknowledged' } });
    }
    return route.fulfill({ json: { accepted: true } });
  });
  try {
    await page.goto('/');
    await page.getByRole('button', { name: 'Manual drive' }).click();
    const dialog = page.getByRole('dialog', { name: 'Manual drive' });
    await page.keyboard.down('ArrowUp');
    await expect.poll(() => actions).toEqual(['arm']);
    await page.keyboard.up('ArrowUp');
    await page.keyboard.press('Space');
    await expect(dialog.locator('.drive-status')).toHaveText('Waiting for stop acknowledgement…');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Manual drive' }).click();
    await page.keyboard.down('ArrowRight');
    expect(actions).toEqual(['arm']);
    armReply();
    await expect.poll(() => actions).toEqual(['arm', 'stop']);
    stopReply();
    await expect.poll(() => actions.includes('hold:right')).toBe(true);
    expect(actions.slice(0, 4)).toEqual(['arm', 'stop', 'arm', 'hold:right']);
    expect(actions).not.toContain('hold:forward');
    await page.keyboard.up('ArrowRight');
    await expect(dialog.locator('.drive-status')).toContainText('Standing still.');
  } finally {
    armReply();
    stopReply();
  }
});

async function dockedRobot(
  page: Page,
  drive: {
    post: (body: unknown) => { status?: number; json: unknown };
    stopUncertain?: () => boolean;
    coordinationArmed?: boolean;
    coordinatedSteering?: boolean;
  },
) {
  const snapshot = {
    phase: 'docked' as const,
    battery: 80,
    coordinationArmed: drive.coordinationArmed === true,
    activeMap: 'main',
    navigationMap: 'main',
    maps: [{ id: 'main', name: 'Main floor', revision: 'v1' }],
  };
  await mockBridge(page, snapshot);
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({ json: { ...demoMaps.main, deviceId: device.id, revision: 'v1' } }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/main/view', route => route.fulfill({ json: null }));
  const commands: string[] = [];
  const posts: unknown[] = [];
  await page.route('**/api/v1/commands', route => {
    const body = route.request().postDataJSON();
    commands.push(body.command.kind);
    return route.fulfill({ json: { id: body.id, status: 'verified' } });
  });
  await page.route('**/api/v1/drive', route => {
    if (route.request().method() === 'GET')
      return route.fulfill({
        json: {
          available: true,
          goToAvailable: true,
          leaveDockAvailable: true,
          coordinatedSteering: drive.coordinatedSteering,
          stopUncertain: drive.stopUncertain?.() ?? false,
        },
      });
    const body = route.request().postDataJSON();
    posts.push(body);
    return route.fulfill(drive.post(body));
  });
  const publish = (next: Partial<Snapshot>) =>
    page.evaluate(
      value =>
        window.dispatchEvent(
          new MessageEvent('mock-drive-snapshot', {
            data: JSON.stringify(value),
          }),
        ),
      { ...emptySnapshot, connection: 'online', device, ...snapshot, ...next },
    );
  return { commands, posts, publish };
}

test('leaving the dock is one direct request without a point, and the home tool is hidden while docked', async ({
  page,
}) => {
  const { commands, posts, publish } = await dockedRobot(page, {
    post: () => ({ json: { state: 'leaveDockAcknowledged' } }),
  });
  await page.goto('/');
  await expect(page.locator('.dashboard .map-canvas')).toBeVisible();
  const exit = page
    .locator('.dashboard .drive-header-actions')
    .getByRole('button', { name: 'Leave the dock', exact: true });
  const home = page.getByRole('button', { name: 'Return to charging dock', exact: true });
  await expect(exit).toBeEnabled();
  await expect(home).toHaveCount(0);
  await exit.click();
  await expect.poll(() => posts).toEqual([{ action: 'leaveDock', device: device.id }]);
  await expect(
    page.getByText(
      'The robot is leaving the dock and will stop in front of it. It may announce remote control and run its fan.',
    ),
  ).toBeVisible();
  await expect(exit).toBeDisabled();
  expect(commands).toEqual([]);
  // Off the dock and at rest: the notice ends, the exit tool goes and the home tool takes its place.
  await publish({ phase: 'idle' });
  await expect(page.getByText(/is leaving the dock/)).toHaveCount(0);
  await expect(exit).toHaveCount(0);
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
  await expect(dialog.getByRole('button', { name: 'Return to charging dock', exact: true })).toBeEnabled();
  expect(posts).toHaveLength(1);
});

test('the home tool of the map asks before it ends a running task', async ({ page }) => {
  const { commands, publish } = await dockedRobot(page, { post: () => ({ json: {} }) });
  await page.goto('/');
  await expect(page.locator('.dashboard .map-canvas')).toBeVisible();
  await publish({ phase: 'cleaning', workActive: true, canCancel: true, cleaningJob: true, jobControl: 'pause' });
  const home = page
    .locator('.dashboard .drive-header-actions')
    .getByRole('button', { name: 'Return to charging dock', exact: true });
  await home.click();
  const question = page.getByRole('dialog');
  await question.getByRole('button', { name: 'Keep current operation' }).click();
  await expect(question).toHaveCount(0);
  expect(commands).toEqual([]);
  await home.click();
  await question.getByRole('button', { name: 'Cancel operation and continue' }).click();
  await expect.poll(() => commands).toEqual(['dock']);
});

test('manual drive offers the same direct exit from the dock and no point picker for it', async ({ page }) => {
  const { commands, posts } = await dockedRobot(page, { post: () => ({ json: { state: 'leaveDockAcknowledged' } }) });
  await page.goto('/');
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  await expect(dialog.getByRole('button', { name: 'Return to charging dock', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Leave the dock', exact: true }).click();
  await expect(dialog.getByText('Choose a clear point outside the dock')).toHaveCount(0);
  await expect(dialog.locator('.drive-target-status')).toContainText('The robot is leaving the dock');
  // The robot moves by itself meanwhile: no steering until it is out. Forward can already wait for it.
  await expect(dialog.getByRole('button', { name: 'Turn left', exact: true })).toBeDisabled();
  expect(posts).toEqual([{ action: 'leaveDock', device: device.id }]);
  expect(commands).toEqual([]);
});

test('the forward arrow takes the robot out of the dock, and drives on while it is held', async ({ page }) => {
  const { posts, publish } = await dockedRobot(page, {
    post: body => {
      const { action } = body as { action: string };
      return {
        json:
          action === 'leaveDock'
            ? { state: 'leaveDockAcknowledged' }
            : action === 'arm'
              ? { lease: 'fixture' }
              : action === 'stop'
                ? { state: 'stopAcknowledged' }
                : { accepted: true },
      };
    },
  });
  const actions = () => posts.map(body => (body as { action: string }).action);
  await page.goto('/');
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  await expect(dialog.getByRole('button', { name: 'Leave the dock', exact: true })).toBeEnabled();
  // A turn on the dock says what to do and sends nothing.
  await page.keyboard.press('ArrowLeft');
  await expect(dialog.locator('.drive-status')).toHaveText('The robot must be idle and off its dock.');
  expect(posts).toEqual([]);
  await dialog.getByRole('button', { name: 'Forward', exact: true }).hover();
  await page.mouse.down();
  await expect(dialog.locator('.drive-target-status')).toContainText('The robot is leaving the dock');
  expect(actions()).toEqual(['leaveDock']);
  await publish({ phase: 'idle' });
  await expect.poll(actions).toContain('hold');
  expect(actions().slice(0, 3)).toEqual(['leaveDock', 'arm', 'hold']);
  await page.mouse.up();
  await expect(dialog.locator('.drive-status')).toContainText('Standing still.');
});

test('forward on a dock that dries the mop pads asks before it ends the drying', async ({ page }) => {
  const { commands, posts, publish } = await dockedRobot(page, {
    post: () => ({ json: { state: 'leaveDockAcknowledged' } }),
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  await publish({ phase: 'stationBusy', stationStatus: 'stationDrying', station: ['stopDry'] });
  await expect(dialog.getByRole('button', { name: 'Leave the dock', exact: true })).toHaveCount(0);
  await page.keyboard.press('ArrowUp');
  await expect(dialog.getByText('The dock is drying the mop pads')).toBeVisible();
  expect(commands).toEqual([]);
  await dialog.getByRole('button', { name: 'Stop drying and leave' }).click();
  await expect.poll(() => commands).toEqual(['stopDry']);
  expect(posts).toEqual([]);
  await publish({ phase: 'docked' });
  await expect.poll(() => posts).toEqual([{ action: 'leaveDock', device: device.id }]);
});

test('a refused exit names the cause when the service knows it, and an unconfirmed stop keeps the interlock message', async ({
  page,
}) => {
  let uncertain = false;
  let reply: { status?: number; json: unknown; uncertain?: boolean } = {
    status: 409,
    json: { reason: 'robotNotReady' },
  };
  const { posts } = await dockedRobot(page, {
    // The page reads the status every three seconds: the stop is uncertain only once this exit was sent.
    post() {
      uncertain = reply.uncertain === true;
      return { status: reply.status, json: reply.json };
    },
    stopUncertain: () => uncertain,
  });
  await page.goto('/');
  const exit = page
    .locator('.dashboard .drive-header-actions')
    .getByRole('button', { name: 'Leave the dock', exact: true });
  await expect(exit).toBeEnabled();
  await exit.click();
  await expect(page.getByRole('alert').filter({ hasText: 'The robot is not ready to leave' })).toBeVisible();
  await expect(exit).toBeEnabled();
  reply = { status: 409, json: { reason: 'activeRunConflict' } };
  await exit.click();
  await expect(page.getByRole('alert').filter({ hasText: 'A shared plan controls the robot' })).toBeVisible();
  reply = { status: 409, json: {} };
  await exit.click();
  await expect(page.getByRole('alert').filter({ hasText: 'The leave-dock command was refused' })).toBeVisible();
  reply = { json: { state: 'uncertain' }, uncertain: true };
  await exit.click();
  await expect(page.getByRole('alert').filter({ hasText: 'Leaving the dock was not confirmed' })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'Stop could not be verified' })).toBeVisible();
  expect(posts).toHaveLength(4);
});

test('an older coordinated engine can still leave its dock and explains why steering is unavailable', async ({
  page,
}) => {
  const { posts } = await dockedRobot(page, {
    post: () => ({ json: { state: 'leaveDockAcknowledged' } }),
    coordinationArmed: true,
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  await expect(
    dialog.getByText('Update the Dreame engine on the controlling computer to steer with the arrows.'),
  ).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Forward', exact: true })).toBeDisabled();
  const exit = dialog.getByRole('button', { name: 'Leave the dock', exact: true });
  await expect(exit).toBeEnabled();
  await exit.click();
  await expect.poll(() => posts).toEqual([{ action: 'leaveDock', device: device.id }]);
});

test('a coordinated robot accepts keyboard and pointer holds after leaving its dock', async ({ page }) => {
  const { posts, publish } = await dockedRobot(page, {
    coordinationArmed: true,
    coordinatedSteering: true,
    post(body) {
      switch ((body as { action: string }).action) {
        case 'leaveDock':
          return { json: { state: 'leaveDockAcknowledged' } };
        case 'arm':
          return { json: { lease: 'drive-lease' } };
        case 'hold':
        case 'rest':
          return { json: { accepted: true } };
        default:
          return { json: { state: 'stopAcknowledged' } };
      }
    },
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Leave the dock', exact: true }).click();
  await expect(page.getByText(/is leaving the dock/)).toBeVisible();
  await publish({ phase: 'idle' });
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
  await page.keyboard.down('ArrowUp');
  await expect.poll(() => posts).toContainEqual(expect.objectContaining({ action: 'hold', direction: 'forward' }));
  await page.keyboard.up('ArrowUp');
  await expect(dialog.locator('.drive-status')).toContainText('Standing still.');
  await dialog.getByRole('button', { name: 'Turn left' }).hover();
  await page.mouse.down();
  await expect.poll(() => posts).toContainEqual(expect.objectContaining({ action: 'hold', direction: 'left' }));
  await page.mouse.up();
  await expect(dialog.locator('.drive-status')).toContainText('Standing still.');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect.poll(() => posts.at(-1)).toEqual({ action: 'stop', lease: 'drive-lease' });
  expect(posts.filter(body => ['arm', 'stop'].includes((body as { action: string }).action))).toHaveLength(2);
});

test('manual-drive home tool sends the existing dock command without a map and can stop a return', async ({ page }) => {
  await mockBridge(page, { phase: 'idle', battery: 80, activeMap: null, navigationMap: null });
  await page.route('**/api/v1/drive', route => {
    expect(route.request().method()).toBe('GET');
    return route.fulfill({ json: { available: true, goToAvailable: true, stopUncertain: false } });
  });
  const commands: string[] = [];
  await page.route('**/api/v1/commands', route => {
    const body = route.request().postDataJSON();
    commands.push(body.command.kind);
    return route.fulfill({ json: { id: body.id, status: 'verified' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  const home = dialog.getByRole('button', { name: 'Return to charging dock', exact: true });
  await expect(dialog.getByRole('button', { name: 'Go to point', exact: true })).toBeDisabled();
  await expect(home).toBeEnabled();
  await home.click();
  await expect.poll(() => commands).toEqual(['dock']);
  await expect(dialog.locator('.drive-target-status')).toContainText('Return to dock command acknowledged');
  await dialog.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect.poll(() => commands).toEqual(['dock', 'stop']);
});

test('the new driving console follows the selected palette, including held and stop controls', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await mockBridge(page, {
    phase: 'idle',
    activeMap: 'main',
    maps: [{ id: 'main', name: 'Main floor', revision: 'v1' }],
  });
  await page.route('**/api/v1/maps/main?*', route =>
    route.fulfill({ json: { ...demoMaps.main, deviceId: device.id, revision: 'v1' } }),
  );
  await page.route('**/api/v1/devices/test-robot/maps/main/view', route => route.fulfill({ json: null }));
  await page.route('**/api/v1/drive', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { available: true, stopUncertain: false } });
    const { action } = route.request().postDataJSON();
    return route.fulfill({
      json:
        action === 'arm'
          ? { lease: 'fixture' }
          : action === 'stop'
            ? { state: 'stopAcknowledged' }
            : { accepted: true },
    });
  });
  await page.goto('/');
  const root = page.locator('html');
  const toggle = page.locator('.dreame-theme-toggle:visible');
  const launcher = page.getByRole('button', { name: 'Manual drive', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  const forward = dialog.getByRole('button', { name: 'Forward', exact: true });
  const stop = dialog.getByRole('button', { name: 'Stop', exact: true });
  for (const viewport of [
    { width: 1440, height: 930 },
    { width: 850, height: 800 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    for (const mode of ['light', 'dark'] as const) {
      if ((await root.getAttribute('data-theme')) !== mode) await toggle.click();
      await expect(root).toHaveAttribute('data-theme', mode);
      const dark = mode === 'dark';
      await expect(launcher).toHaveCSS('background-color', dark ? 'rgb(35, 70, 55)' : 'rgb(226, 242, 232)');
      await launcher.click();
      await page.mouse.move(0, 0);
      await expect(dialog).toBeVisible();
      await expect(dialog.locator('.drive-preview-map .map-stage')).toHaveCSS(
        'background-color',
        dark ? 'rgb(31, 46, 41)' : 'rgb(247, 248, 249)',
      );
      await expect(dialog.locator('.drive-console')).toHaveCSS(
        'background-color',
        dark ? 'rgb(21, 33, 29)' : 'rgb(251, 253, 251)',
      );
      await expect(forward).toHaveCSS('background-color', dark ? 'rgb(25, 38, 34)' : 'rgb(255, 255, 255)');
      await expect(stop).toHaveCSS('background-color', dark ? 'rgb(72, 44, 42)' : 'rgb(250, 240, 237)');
      await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
      await page.keyboard.down('ArrowUp');
      try {
        await expect(forward).toHaveAttribute('data-held', 'true');
        await expect(forward).toHaveCSS('background-color', dark ? 'rgb(139, 212, 174)' : 'rgb(27, 107, 80)');
        await expect(forward).toHaveCSS('color', dark ? 'rgb(20, 32, 29)' : 'rgb(255, 255, 255)');
        await expect(dialog.locator('.drive-status')).toHaveText('Sending direction…');
      } finally {
        await page.keyboard.up('ArrowUp');
      }
      await expect(dialog.locator('.drive-status')).toContainText('Standing still.');
      await expect(forward).not.toHaveAttribute('data-held', 'true');
      await dialog.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      // The pointer may now be over the launcher; keep its hover state out of the next assertion.
      await page.mouse.move(0, 0);
    }
  }
});
