import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { components } from '../scripts/dev/config.mts';
import { startComponent } from '../scripts/dev/server.mts';

const system = components.hub.origin + '/api/v1/system/';
const trackingKey = 'homehub.management.operations.v1';
const unavailable = 'תוצאת המשימה אינה זמינה ביומן. בדקו את מצב הרכיב.';
const moment = new Date().toISOString();
const requestId = (now = Date.now()) => 'ff' + now.toString(16).padStart(12, '0') + 'a'.repeat(18);

function application(id, port) {
  return {
    id,
    label: id,
    port,
    url: 'http://127.0.0.1:' + port + '/',
    status: 'ready',
    active: { version: '1.0.0', buildId: 'a'.repeat(32) },
    previous: null,
    desired: 'running',
    processId: 1,
    startedAt: moment,
    checkedAt: moment,
    reason: null,
    inMaintenance: false,
    recovery: null,
  };
}

/**
 * A Platform behind the management page. `clock` says whether it keeps one request from running twice. It counts what
 * the page asked, and `runs` holds the requests that it carried out.
 */
async function platform(page, { clock }) {
  const state = { clock, jobs: [], details: 0, posts: [], runs: [], statusFails: false, loseReply: false };
  const json = (route, status, value) => route.fulfill({ status, json: value });
  await page.route(system + '**', route => {
    const request = route.request();
    const path = request.url().slice(system.length);
    if (request.method() === 'POST') {
      const id = request.headers()['idempotency-key'];
      state.posts.push([path, id]);
      if (state.missingCommand) return json(route, 404, { error: 'notFound' });
      if (id && !state.clock) return json(route, 503, { error: 'unavailable' });
      let job = state.jobs.find(item => item.id === id);
      if (!job) {
        const [, app, action] = path.split('/');
        job = { id: id ?? 'b'.repeat(32), action, args: [app], status: 'queued', queuedAt: moment };
        state.jobs.push(job);
        state.runs.push(path);
      }
      if (state.loseReply) {
        state.loseReply = false;
        return route.abort();
      }
      return json(route, 202, job);
    }
    if (path === 'status') {
      if (state.statusFails) return json(route, 503, { error: 'unavailable' });
      return json(route, 200, {
        apiVersion: 1,
        apps: [application('hub', components.hub.port), application('camera', components.camera.port)],
        ...(state.clock ? { operationClock: 1 } : { operationRequests: 1 }),
      });
    }
    if (path === 'operations') return json(route, 200, state.jobs);
    if (path.startsWith('operations/')) {
      state.details++;
      const job = state.jobs.find(item => item.id === path.split('/')[1]);
      return json(route, job ? 200 : 404, job ?? { error: 'notFound' });
    }
    return json(route, 200, []);
  });
  return state;
}

test('The management page follows a maintenance job to an end that it can prove', { timeout: 120000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  t.after(() => browser.close());
  const server = await startComponent(components.hub, ['hub']);
  t.after(() => server.close());

  /** Opens the page over its own Platform, with jobs that an earlier visit of this tab left. */
  async function open(t, options, tracked = []) {
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const state = await platform(page, options);
    await page.addInitScript(
      ([key, jobs]) => {
        if (jobs.length && !sessionStorage.getItem(key)) sessionStorage.setItem(key, JSON.stringify(jobs));
      },
      [trackingKey, tracked],
    );
    await page.goto(components.hub.origin + '/manage/');
    const restart = page
      .locator('#services [data-app="camera"]')
      .getByRole('button', { name: 'הפעל מחדש', exact: true });
    const stored = () => page.evaluate(key => JSON.parse(sessionStorage.getItem(key) ?? '[]'), trackingKey);
    return { page, state, restart, stored };
  }
  const waiting = () => [{ id: requestId(), target: 'camera', route: 'apps/camera/restart' }];
  const enabled = button => button.and(button.page().locator(':enabled')).waitFor();

  await t.test('after a return to an older Platform the result is unknown and the component is free', async t => {
    const { page, state, restart, stored } = await open(t, { clock: false }, waiting());
    await page.locator('#feedback').getByText(unavailable).waitFor();
    await enabled(restart);
    assert.deepEqual(await stored(), []);
    assert.deepEqual(state.posts, [], 'nothing is sent again to a Platform that may run it twice');
    const asked = state.details;
    await page.waitForTimeout(3500);
    assert.equal(state.details, asked, 'an answered question is not asked again');
    assert.equal(await page.locator('#feedback').getByText(unavailable).isVisible(), true);
  });

  await t.test('a job that still runs there keeps the component closed', async t => {
    const tracked = waiting();
    const context = await open(t, { clock: false }, []);
    context.state.jobs = [
      { id: 'c'.repeat(32), action: 'restart', args: ['camera'], status: 'running', queuedAt: moment },
    ];
    await context.page.evaluate(
      ([key, jobs]) => sessionStorage.setItem(key, JSON.stringify(jobs)),
      [trackingKey, tracked],
    );
    await context.page.reload();
    await context.page.locator('#feedback').getByText(unavailable).waitFor();
    await context.page.waitForTimeout(1000);
    assert.equal(await context.restart.isDisabled(), true);
  });

  await t.test('without a known Platform nothing is sent and the job is kept', async t => {
    const tracked = waiting();
    const { page, state, restart, stored } = await open(t, { clock: true }, []);
    state.statusFails = true;
    await page.evaluate(([key, jobs]) => sessionStorage.setItem(key, JSON.stringify(jobs)), [trackingKey, tracked]);
    await page.reload();
    await page.locator('#feedback').getByText('המעקב מנותק. המערכת תנסה להתחבר שוב.').waitFor();
    assert.equal(await restart.isDisabled(), true);
    assert.deepEqual([state.posts, await stored()], [[], tracked]);
    state.statusFails = false;
    await page.waitForFunction(() => document.querySelector('#feedback')?.textContent?.includes('הפעולה מתבצעת'));
    assert.deepEqual(state.runs, ['apps/camera/restart']);
  });

  await t.test('a lost reply and a reload ask for the same request and run it once', async t => {
    const { page, state, restart, stored } = await open(t, { clock: true });
    state.loseReply = true;
    await enabled(restart);
    await restart.click();
    await page.waitForFunction(() => document.querySelector('#feedback')?.textContent?.includes('הפעולה מתבצעת'));
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#feedback')?.textContent?.includes('הפעולה מתבצעת'));
    assert.deepEqual(state.runs, ['apps/camera/restart']);
    assert.equal(new Set(state.posts.map(([, id]) => id)).size, 1);
    state.jobs[0] = { ...state.jobs[0], status: 'completed' };
    await page.locator('#feedback').getByText('הפעולה הושלמה.').waitFor();
    assert.deepEqual(await stored(), []);
    await enabled(restart);
  });

  await t.test('a command that the Hub does not know ends as a refusal', async t => {
    const { page, state, restart, stored } = await open(t, { clock: true }, []);
    state.missingCommand = true;
    await page.evaluate(([key, jobs]) => sessionStorage.setItem(key, JSON.stringify(jobs)), [trackingKey, waiting()]);
    await page.reload();
    await enabled(restart);
    assert.equal(state.posts.length, 1);
    assert.deepEqual([await stored(), state.runs], [[], []]);
  });
});
