import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as secureServer } from 'node:https';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  changedLight,
  colorTone,
  haloKind,
  kelvinColor,
  lightSummary,
  profileAction,
  toneColor,
  valueAt,
} from '../apps/lighting/web/light.ts';
import { scheduleLight } from '../apps/lighting/web/schedule-action.ts';
import { lengthText } from '../shared/ui/react/length-text.ts';
import { remainingText } from '../apps/switcher/web/words.ts';
import { daysText, houseTime, inLines, lengthOf, overlaps, partsOf } from '../apps/switcher/web/schedule-plan.ts';
import { nearTime } from '../shared/ui/react/near-time.ts';
import { withoutManifest } from '../platform/gateway-proxy.mts';
import { testCertificate } from './tls-fixture.mjs';
import { testWorkspace } from './workspace.mjs';
import {
  assertRecoveredPlaybackControls,
  clickCameraControl,
  exerciseCameraPlayback,
} from './camera-playback-fixture.mjs';

const run = promisify(execFile);

test('Camera talk retries a lost stop reply without taking the microphone again', { timeout: 40000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
  const commands = [];
  const server = createServer(async (req, res) => {
    const shared = /\/((?:bounded-json|talk-microphone|talk-capture)\.js)$/.exec(req.url ?? '')?.[1];
    if (shared)
      return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(await readFile(join('shared/ui', shared)));
    const script = /\/((?:live-talk|talk-[a-z]+)\.js)$/.exec(req.url ?? '')?.[1];
    if (script)
      return res
        .writeHead(200, { 'Content-Type': 'text/javascript' })
        .end(await readFile(join('apps/camera/public', script)));
    if (req.method === 'POST') {
      const parts = [];
      for await (const part of req) parts.push(part);
      const value = JSON.parse(Buffer.concat(parts));
      commands.push(value);
      if (value.action === 'stop' && commands.filter(item => item.action === 'stop').length === 1)
        return res.writeHead(504).end();
      return res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ accepted: true, dropped: 0 }));
    }
    return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`
      <button>דיבור</button><p role="status" hidden></p><script type="module">
      import { bindLiveTalk } from '/live-talk.js';
      const button = document.querySelector('button');
      const status = document.querySelector('p');
      const trace = [];
      const record = (event, detail = {}) => {
        if (trace.length < 80) trace.push({ event, ...detail });
      };
      new MutationObserver(() => record('status', { text: status.textContent, hidden: status.hidden }))
        .observe(status, { attributes: true, childList: true, characterData: true, subtree: true });
      for (const event of ['focus', 'blur']) window.addEventListener(event, () => record(event));
      document.addEventListener('visibilitychange', () => record('visibility', { hidden: document.hidden }));
      window.microphoneRequests = 0;
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => {
        window.microphoneRequests++;
        const context = new AudioContext({ sampleRate: 48000 });
        record('synthetic-source-created', { state: context.state, activation: navigator.userActivation?.isActive });
        context.addEventListener('statechange', () => record('synthetic-source-state', { state: context.state }));
        const destination = context.createMediaStreamDestination();
        const source = context.createConstantSource();
        source.offset.value = 0.01;
        window.setMicrophoneLevel = value => { source.offset.value = value; };
        source.connect(destination);
        source.start();
        const track = destination.stream.getAudioTracks()[0];
        const stop = track.stop.bind(track);
        let closed = false;
        track.stop = () => {
          if (closed) return;
          closed = true;
          stop(); source.stop(); void context.close().catch(() => {});
        };
        // Unlike a real microphone this fixture has its own Web Audio source.
        // Do not hand over a stream until its generating context is running.
        try {
          await context.resume();
          if (context.state !== 'running') throw new Error('synthetic microphone not running');
          record('synthetic-source-ready', { state: context.state, rate: context.sampleRate });
          return destination.stream;
        } catch (error) {
          record('synthetic-source-error', { name: error.name, message: error.message });
          track.stop();
          throw error;
        }
      } });
      const show = view => {
        button.setAttribute('aria-label', view.label ?? 'פתח דיבור דו־צדדי');
        button.setAttribute('aria-pressed', view.active);
        status.textContent = view.message;
        status.hidden = !view.message;
      };
      const call = bindLiveTalk({ id: 'fixture', owner: crypto.randomUUID(), player: {} },
        show, () => {}, () => { throw new Error('unexpected reconnect'); });
      button.addEventListener('click', call.press);
      window.talkFixtureDiagnostics = () => ({ trace, microphoneRequests: window.microphoneRequests,
        status: status.textContent, button: button.getAttribute('aria-label'), hidden: document.hidden,
        focused: document.hasFocus(), secure: isSecureContext, encoder: typeof AudioEncoder,
        worklet: typeof AudioWorkletNode, metrics: call.metrics() });
      </script>`);
  });
  const port = await listen(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  const browserErrors = [];
  const remember = (kind, message) => {
    if (browserErrors.length < 20) browserErrors.push({ kind, message });
  };
  page.on('pageerror', error => remember('pageerror', error.message));
  page.on('console', message => {
    if (['warning', 'error'].includes(message.type())) remember(message.type(), message.text());
  });
  page.on('requestfailed', request =>
    remember('requestfailed', `${new URL(request.url()).pathname}: ${request.failure()?.errorText}`),
  );
  try {
    await page.goto('http://127.0.0.1:' + port);
    await Promise.all([
      page.waitForResponse(
        response =>
          response.url().endsWith('/talk') &&
          response.request().method() === 'POST' &&
          response.request().postDataJSON().action === 'frames' &&
          response.ok(),
      ),
      page.getByRole('button', { name: 'דיבור', exact: true }).click(),
    ]);
    await page.getByText('השיחה פתוחה', { exact: true }).waitFor();
    assert.ok(
      commands.some(
        item =>
          item.action === 'frames' &&
          item.packets.length >= 4 &&
          item.packets.every(packet => Buffer.from(packet, 'base64').length > 0),
      ),
    );
    await page.getByRole('button', { name: 'סגור דיבור דו־צדדי' }).click();
    await page.getByRole('button', { name: 'נסה שוב לסגור את הדיבור' }).click();
    const open = page.getByRole('button', { name: 'פתח דיבור דו־צדדי' });
    await open.waitFor();
    const stops = commands.filter(item => item.action === 'stop');
    assert.equal(stops.length, 2);
    assert.deepEqual(stops[0], stops[1]);
    assert.equal(await page.evaluate(() => window.microphoneRequests), 1);
    await open.click();
    await page.getByText('השיחה פתוחה', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.microphoneRequests), 2);
    // A silent microphone changes the status only. The call keeps its lease and
    // the camera keeps receiving ordinary packets instead of empty ones.
    const before = commands.length;
    await page.evaluate(() => window.setMicrophoneLevel(0));
    await page.getByText(/^השיחה פתוחה, אבל לא נקלט קול/).waitFor({ timeout: 12000 });
    await page.evaluate(() => window.setMicrophoneLevel(0.01));
    await page.getByText('השיחה פתוחה', { exact: true }).waitFor();
    const during = commands.slice(before);
    assert.ok(during.length > 10 && during.every(item => item.action === 'frames'));
    assert.ok(during.flatMap(item => item.packets).every(packet => Buffer.from(packet, 'base64').length > 15));
    await page.getByRole('button', { name: 'סגור דיבור דו־צדדי' }).click();
    await open.waitFor();
  } catch (error) {
    // Never log packet bytes or leases. Preserve the failed assertion and expose
    // which stage of the actual browser pipeline was reached before it failed.
    const diagnostics = await page.evaluate(() => window.talkFixtureDiagnostics?.()).catch(() => undefined);
    t.diagnostic(
      JSON.stringify({
        diagnostics,
        browserErrors,
        commands: commands.map(item => ({ action: item.action, packetCount: item.packets?.length })),
      }),
    );
    throw error;
  }
});

test('A lamp is drawn in the colours that it reports, and a profile keeps one kind of halo colour', () => {
  assert.equal(toneColor(0, 100), 0xff0000);
  assert.equal(toneColor(120, 100), 0x00ff00);
  assert.equal(toneColor(240, 0), 0xffffff);
  for (const color of [0xff9a3c, 0x3f6bff, 0x40ff83, 0xff5fa2]) {
    const { hue, saturation } = colorTone(color);
    const back = toneColor(hue, saturation);
    for (const shift of [16, 8, 0]) assert.ok(Math.abs(((color >> shift) & 255) - ((back >> shift) & 255)) < 6);
  }
  assert.deepEqual(colorTone(0x808080), { hue: 0, saturation: 0 });
  // The warmest and the coolest white are the ends of the scale, and no value leaves it.
  const blue = kelvin => kelvinColor(kelvin) & 255;
  for (let kelvin = 2700; kelvin < 6500; kelvin += 100) assert.ok(blue(kelvin) <= blue(kelvin + 100), String(kelvin));
  assert.equal(kelvinColor(2000), kelvinColor(2700));
  assert.equal(kelvinColor(9000), kelvinColor(6500));
  // A press on a slider: the ends are reached half a thumb before the edge, and every value is a step.
  const level = at => valueAt(at, 228, 28, { min: 1, max: 100, step: 1 });
  assert.deepEqual([-5, 14, 114, 214, 300].map(level), [1, 1, 51, 100, 100]);
  assert.equal(valueAt(101, 226, 26, { min: 2700, max: 6500, step: 50 }) % 50, 0);

  const reported = { ambient_power: true, ambient_rgb: 0xff0000, ambient_kelvin: 4000, ambient_hue: 220 };
  assert.deepEqual(
    [1, 2, 3].map(ambient_mode => haloKind({ ...reported, ambient_mode })),
    ['rgb', 'white', 'tone'],
  );
  const white = changedLight({ ...reported, ambient_mode: 1 }, { ambient_kelvin: 5000 });
  assert.equal(haloKind(white), 'white');
  assert.deepEqual(profileAction({ ...white, main_power: false }, 500), {
    main_power: false,
    ambient_power: true,
    transition_ms: 500,
    ambient_brightness: 35,
    ambient_kelvin: 5000,
  });
  const night = profileAction({ main_power: true, main_night: true, main_kelvin: 3000 }, 0);
  assert.equal(night.main_night, true);
  assert.ok(!('main_kelvin' in night), 'the lamp refuses a white beside its night light');
  assert.equal(lightSummary({}), 'מצב לא ידוע');
  assert.equal(lightSummary({ main_power: false, ambient_power: false }), 'כבויה');
  assert.equal(lightSummary({ main_power: true, main_brightness: 30, ambient_power: true }), 'ראשית 30% · הילה');
});

test('A plug schedule is drawn in the week and said in words', () => {
  assert.deepEqual([45, 60, 90, 120, 135, 240].map(lengthText), [
    '45 דק׳',
    'שעה',
    'שעה וחצי',
    'שעתיים',
    'שעתיים ו־15 דק׳',
    '4 שעות',
  ]);
  assert.equal(remainingText('00:41:12'), '42 דק׳');
  assert.equal(remainingText('00:00:00'), undefined);
  assert.equal(remainingText(null), undefined);
  assert.equal(daysText([0, 1, 2, 3, 6]), 'א׳–ה׳');
  assert.equal(daysText([5, 4]), 'ו׳–ש׳');
  assert.equal(daysText([2, 6]), 'א׳ · ד׳');
  // Friday evening to the morning after: one part in each of the two days.
  const night = { start: '22:00', end: '06:00', days: [4] };
  assert.equal(lengthOf(night), 480);
  assert.deepEqual(partsOf(night, 4), [{ from: 22 / 24, to: 1 }]);
  assert.deepEqual(partsOf(night, 5), [{ from: 0, to: 6 / 24 }]);
  assert.deepEqual(partsOf(night, 6), []);
  assert.deepEqual(partsOf({ ...night, end: '00:00' }, 5), []);
  const existing = { ...night, id: '1', enabled: true };
  assert.equal(overlaps({ start: '05:00', end: '07:00', days: [5] }, [existing]), true);
  assert.equal(overlaps({ start: '06:00', end: '07:00', days: [5] }, [existing]), false);
  assert.equal(overlaps({ start: '05:00', end: '07:00', days: [5] }, [existing], '1'), false);
  assert.equal(overlaps({ start: '05:00', end: '07:00', days: [5] }, [{ ...existing, enabled: false }]), false);
  // The night from Sunday to Monday passes the end of the numbers of the week.
  const sunday = { ...existing, days: [6] };
  assert.equal(overlaps({ start: '05:00', end: '07:00', days: [0] }, [sunday]), true);
  const { placed, lines } = inLines([
    { from: 0.5, to: 0.7 },
    { from: 0, to: 0.6 },
    { from: 0.6, to: 1 },
  ]);
  assert.equal(lines, 2);
  assert.deepEqual(
    placed.map(({ line }) => line),
    [0, 1, 0],
  );
  assert.deepEqual(houseTime(Date.parse('2027-02-04T22:30:00Z')), { day: 4, passed: 30 / 1440 });
});

test('A schedule says when it runs in the words of the home, by the clock of Israel', () => {
  const now = Date.parse('2027-02-04T22:30:00Z'); // Already Friday in Israel.
  assert.equal(nearTime(Date.parse('2027-02-05T18:30:00+02:00'), now), 'היום ב־18:30');
  assert.equal(nearTime(Date.parse('2027-02-06T08:05:00+02:00'), now), 'מחר ב־08:05');
  assert.equal(nearTime(Date.parse('2027-02-07T18:30:00+02:00'), now), 'יום ראשון ב־18:30');
  assert.equal(nearTime(Date.parse('2027-02-12T18:30:00+02:00'), now), '12.2 ב־18:30');
  const rule = action => scheduleLight({ profile: null, action }, []);
  assert.equal(rule({ main_power: false, ambient_power: false, transition_ms: 0 }).title, 'כיבוי מלא');
  assert.deepEqual(rule({ ambient_brightness: 20 }), {
    title: 'עוצמת ההילה · 20%',
    light: { ambient_power: true, ambient_brightness: 20 },
  });
  assert.equal(scheduleLight({ profile: 'gone', action: null }, []).title, 'פרופיל שנמחק');
});

const deviceId = 'a'.repeat(24);
const profile = {
  id: '52a37cb9-138e-4694-8a8c-665871f7e4ff',
  name: 'ערב בסלון',
  icon: 'moon',
  favorite: true,
  action: { main_power: true, main_brightness: 45, ambient_power: true, ambient_kelvin: 4100, transition_ms: 1000 },
};
const pause = '2026-10-25T01:35:37+02:00';
const lightingRule = {
  name: 'כיבוי קבוע',
  kind: 'weekly',
  action: null,
  profile: profile.id,
  time: '22:30:00',
  end: null,
  at: null,
  days: [0, 2],
  enabled: true,
  paused_until: pause,
  next: 1801730400,
  skipping: false,
};
const lightingRules = [
  { ...lightingRule, id: 'weekly' },
  {
    ...lightingRule,
    id: 'once',
    name: 'כיבוי חד פעמי',
    kind: 'once',
    time: null,
    at: '2027-02-04T20:00:00+02:00',
    days: [],
  },
  { ...lightingRule, id: 'range', name: 'תאורת כניסה', kind: 'range', end: '23:30:00' },
];
const lamp = {
  name: 'מנורת בדיקה',
  online: true,
  pending: false,
  seen: 100,
  active_profile: null,
  device: { id: deviceId, model: 'lamp.test', ip: '192.168.1.2', firmware: '1', commands: ['cron_get'] },
  state: { main_power: true, ambient_power: true, main_brightness: 45, ambient_rgb: 0xefa045 },
  profiles: [profile],
  schedules: lightingRules,
  history: [{ id: 'lighting-history', name: 'הדלקת ערב', time: 1796035000, status: 'verified' }],
  health: { components: { scheduler: { state: 'running' } } },
};
const plug = {
  id: deviceId,
  name: 'מתג בדיקה',
  alias: '',
  room: 'מטבח',
  model: 'plug',
  energy: true,
  favorite: 0,
  busy: false,
  online: true,
  auth_required: false,
  state: 'off',
  watts: null,
  load_seconds: {},
  remaining: null,
  reading_age: 0,
  source: 'udp',
  tcp: null,
  power: true,
  timer: true,
  schedules: true,
  auto_shutdown: true,
  auto_seconds: 1800,
  schedule_summary: { active: 0, stale: false, next: null },
};
const activity = {
  id: 91,
  name: plug.name,
  device_id: plug.id,
  action: 'timer',
  result: 'unverified',
  at: 1796035000,
  cause: null,
  seconds: null,
};
// What the home's computers tell: commands, and what the device did without being asked, with its cause.
const told = [
  { result: 'unverified', place: 'this' },
  { action: 'off', cause: 'auto_shutdown', seconds: 1800 },
  { action: 'on', cause: 'person', seconds: null },
  { action: 'off', cause: 'schedule', seconds: 2700 },
  { action: 'off', cause: null, seconds: null },
  { action: 'on', result: 'verified', place: 'home' },
  { action: 'off', result: 'verified', place: 'other' },
].map((change, index) => ({
  ...activity,
  result: 'observed',
  place: 'home',
  ...change,
  id: 'line-' + index,
  at: activity.at - 1800 * index,
}));
const snapshot = { discovery: 'listening', storage_error: false, devices: [plug], alerts: [activity] };
const revision = 'a'.repeat(24);
const weeklySlot = {
  id: '0',
  start: '07:30',
  end: '08:00',
  days: [0],
  start_at: null,
  end_at: null,
  editable: true,
  enabled: true,
};
const oneTimeSlot = {
  ...weeklySlot,
  id: '1',
  days: [],
  start_at: '2027-02-04T07:30:00+02:00',
  end_at: '2027-02-04T08:00:00+02:00',
  editable: false,
};

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

// Check the actual computed colors, including the combined mouse/keyboard
// interaction that previously replaced a primary button's background.
async function assertPrimaryContrast(page, button) {
  async function check(state) {
    // The colours are read where a transition ends.
    await button.evaluate(element => Promise.allSettled(element.getAnimations().map(({ finished }) => finished)));
    const style = await button.evaluate(element => {
      const css = getComputedStyle(element);
      const paint = new OffscreenCanvas(1, 1).getContext('2d');
      const luminance = color => {
        // A mixed colour is not reported as rgb(), so it is painted and read back.
        paint.fillStyle = color;
        paint.fillRect(0, 0, 1, 1);
        const channels = [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3).map(value => {
          const c = value / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
      };
      const fg = luminance(css.color),
        bg = luminance(css.backgroundColor);
      return {
        ratio: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05),
        background: css.backgroundColor,
        outline: css.outlineStyle,
        focusVisible: element.matches(':focus-visible'),
      };
    });
    assert.ok(style.ratio >= 4.5, `${state}: insufficient contrast ${style.ratio}`);
    return style;
  }
  await page.mouse.move(0, 0);
  const normal = await check('normal');
  await button.hover();
  const hover = await check('hover');
  assert.notEqual(hover.background, normal.background);
  await page.keyboard.press('Tab');
  await button.focus();
  const focused = await check('focus + hover');
  assert.equal(focused.focusVisible, true);
  assert.equal(focused.outline, 'solid');
  await page.mouse.move(0, 0);
  await check('focus without hover');
  await button.hover();
  await page.mouse.down();
  try {
    assert.notEqual((await check('active')).background, hover.background);
  } finally {
    await page.mouse.move(0, 0);
    await page.mouse.up();
  }
}

/** Answers the question that the page itself asks. A native confirm() is never answered here. */
async function answerQuestion(page, question, answer) {
  const dialog = page.getByRole('dialog', { name: 'אישור פעולה' });
  await dialog.getByText(question, { exact: true }).waitFor();
  await dialog.getByRole('button', { name: answer, exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
}

/** Marks, saves and deletes a profile in the page as the gateway shows it. */
async function keepLightingProfile(page, actions) {
  await page.getByRole('button', { name: 'פרופילים', exact: true }).click();
  const card = page.getByRole('article', { name: profile.name });
  const last = async (method, path) => {
    await page
      .locator('#notice')
      .getByText(/נשמר|עודכן|נמחק/)
      .waitFor();
    assert.deepEqual([actions.at(-1).method, actions.at(-1).path], [method, '/api/lighting/profiles' + path]);
    await page.locator('#notice').getByRole('button').click();
    await page.locator('#notice').waitFor({ state: 'detached' });
  };
  await card.getByRole('button', { name: profile.favorite ? 'הסר ממועדפים' : 'הוסף למועדפים' }).click();
  await last('PATCH', '/' + profile.id);
  assert.equal(actions.at(-1).body.favorite, !profile.favorite);
  await page.getByRole('textbox', { name: 'שמירת המצב הנוכחי' }).fill('ערב חדש');
  await page.getByRole('button', { name: 'שמור מצב' }).click();
  await last('POST', '/capture');
  await card.getByRole('button', { name: 'מחק', exact: true }).click();
  await answerQuestion(page, 'למחוק את הפרופיל ״' + profile.name + '״?', 'אישור');
  await last('DELETE', '/' + profile.id);
}

/** Refuses to delete a schedule, and then deletes it. The page may be a frame of another page. */
async function deleteLightingSchedule(page, actions) {
  const [item] = lightingRules;
  const question = 'למחוק את התזמון ״' + item.name + '״?';
  const remove = page.getByRole('article', { name: item.name }).getByRole('button', { name: 'מחק', exact: true });
  const before = actions.length;
  await remove.click();
  await answerQuestion(page, question, 'ביטול');
  await remove.click();
  await answerQuestion(page, question, 'אישור');
  await page.locator('#notice').getByText('התזמון נמחק').waitFor();
  assert.deepEqual(
    actions.slice(before).map(({ method, path }) => ({ method, path })),
    [{ method: 'DELETE', path: '/api/lighting/schedules/' + item.id }],
    'only the agreed deletion is sent',
  );
}

async function exerciseLighting(page, actions) {
  const button = name => page.getByRole('button', { name, exact: true });
  await page.getByLabel('צבע ההילה', { exact: true }).fill('#a126ce');
  await page.locator('#notice').getByText('מצב התאורה אומת').waitFor();
  assert.deepEqual(actions.at(-1).body, { ambient_rgb: 0xa126ce, transition_ms: 0 });
  // A pulled slider shows every value on the lamp, and the lamp hears of the last one only.
  const before = actions.length;
  const level = page.getByRole('slider', { name: 'עוצמה ראשית' });
  const track = await level.boundingBox();
  await page.mouse.move(track.x + track.width * 0.3, track.y + track.height / 2);
  await page.mouse.down();
  await page.mouse.move(track.x + track.width * 0.8, track.y + track.height / 2, { steps: 6 });
  const chosen = Number(await level.inputValue());
  // The page is the built one: the build may drop a colour that the source has.
  const bar = await level.evaluate(element => {
    const groove = element.parentElement;
    const drawn = groove.querySelector('.level');
    return {
      image: getComputedStyle(drawn).backgroundImage,
      rest: getComputedStyle(groove).backgroundColor,
      part: drawn.getBoundingClientRect().right - groove.getBoundingClientRect().left,
      width: groove.clientWidth,
    };
  });
  assert.match(bar.image, /^linear-gradient/, 'the chosen level is drawn');
  assert.notEqual(bar.rest, 'rgba(0, 0, 0, 0)', 'the rest of the level is drawn');
  assert.ok(Math.abs(bar.part / bar.width - chosen / 100) < 0.05, 'the bar ends at the chosen level');
  assert.ok(chosen > 70 && chosen < 90, 'the pull reached ' + chosen);
  await page.locator('.stage').getByText(`ראשית ${chosen}%`, { exact: false }).waitFor();
  assert.equal(actions.length, before, 'nothing is sent while the slider is held');
  await page.mouse.up();
  await page.locator('#notice').getByText('מצב התאורה אומת').waitFor();
  assert.deepEqual(
    actions.slice(before).map(({ body }) => body),
    [{ main_brightness: chosen, transition_ms: 0 }],
  );
  // Under the mouse the slider names the level that a press there gives, and the press gives it.
  const pointed = page.locator('.pointed');
  for (const part of [0.02, 0.37, 0.9]) {
    await page.mouse.move(track.x + track.width * part, track.y + track.height / 2);
    const named = Number((await pointed.textContent()).replace('%', ''));
    await page.mouse.down();
    await pointed.waitFor({ state: 'detached' });
    assert.equal(Number(await level.inputValue()), named, 'the press gives the level that was named');
    await page.mouse.up();
    await page.locator('#notice').getByText('מצב התאורה אומת').waitFor();
    assert.deepEqual(actions.at(-1).body, { main_brightness: named, transition_ms: 0 });
  }
  await page.mouse.move(0, 0);
  await pointed.waitFor({ state: 'detached' });
  const transition = page.getByRole('combobox', { name: 'מעבר בין מצבים' });
  await transition.selectOption('2500');
  await button('פרופילים').click();
  await button('שליטה').click();
  assert.equal(await transition.inputValue(), '2500');
  await button('תאורת לילה').click();
  await page.locator('#notice').getByText('מצב התאורה אומת').waitFor();
  assert.equal(actions.at(-1).body.main_night, true);
  assert.equal(actions.at(-1).body.transition_ms, 2500);
  await transition.selectOption('0');

  let posted, release;
  const deletes = [];
  await page.route('**/api/lighting/preview**', async route => {
    if (route.request().method() === 'POST') {
      posted.resolve();
      const token = await release.promise;
      return route.fulfill({ json: { status: 'verified', token } });
    }
    deletes.push(new URL(route.request().url()).pathname.split('/').at(-1));
    return route.fulfill({ json: { status: 'verified' } });
  });
  const profileRow = page.getByRole('article', { name: profile.name });
  for (const [index, close] of ['סגירה', 'שליטה'].entries()) {
    posted = Promise.withResolvers();
    release = Promise.withResolvers();
    await button('פרופילים').click();
    await profileRow.getByRole('button', { name: 'ערוך' }).click();
    await button('הדגמה חיה לדקה').click();
    await posted.promise;
    await button(close).click();
    assert.equal(await page.getByRole('heading', { name: 'עריכת פרופיל' }).count(), 0);
    const token = 'preview-' + index;
    release.resolve(token);
    await page.locator('#notice').getByText('מצב התאורה הקודם שוחזר').waitFor();
    assert.deepEqual(deletes, ['preview-0', ...(index ? ['preview-1'] : [])]);
  }

  await button('פרופילים').click();
  await profileRow.getByRole('button', { name: 'שכפל' }).click();
  await button('שמירת הפרופיל').click();
  await page.locator('#notice').getByText('הפרופיל נשמר').waitFor();
  assert.equal(actions.at(-1).method, 'POST');
  assert.equal(actions.at(-1).body.action.ambient_kelvin, 4100);
  await profileRow.getByRole('button', { name: 'ערוך' }).click();
  await page.getByRole('textbox', { name: 'שם', exact: true }).fill('ערב חדש');
  await button('שמירת הפרופיל').click();
  await page.locator('#notice').getByText('הפרופיל נשמר').waitFor();
  assert.equal(actions.at(-1).path, '/api/lighting/profiles/' + profile.id);
  assert.equal(actions.at(-1).method, 'PATCH');
  await page.getByRole('textbox', { name: 'שמירת המצב הנוכחי' }).fill('צילום מצב');
  await button('שמור מצב').click();
  await page.locator('#notice').getByText('מצב התאורה נשמר').waitFor();
  assert.equal(actions.at(-1).path, '/api/lighting/profiles/capture');
  await profileRow.getByRole('button', { name: 'מחק' }).click();
  await answerQuestion(page, 'למחוק את הפרופיל ״' + profile.name + '״?', 'אישור');
  await page.locator('#notice').getByText('הפרופיל נמחק').waitFor();
  assert.equal(actions.at(-1).method, 'DELETE');

  await button('תזמונים').click();
  for (const item of lightingRules) await page.getByText(item.name, { exact: true }).waitFor();
  await page.getByText('היסטוריית ביצועים').click();
  await page.getByText('הדלקת ערב', { exact: false }).waitFor();
  for (const item of lightingRules) {
    await page.getByRole('article', { name: item.name }).getByRole('button', { name: 'ערוך' }).click();
    await button('שמירת התזמון').click();
    await page.locator('#notice').getByText('התזמון נשמר').waitFor();
    const { id, next: _next, skipping: _skipping, ...record } = item;
    assert.equal(actions.at(-1).path, '/api/lighting/schedules/' + id);
    assert.deepEqual(actions.at(-1).body, {
      ...record,
      time: record.time?.slice(0, 5) ?? null,
      end: record.end?.slice(0, 5) ?? null,
    });
  }
  await deleteLightingSchedule(page, actions);

  await button('הגדרות').click();
  await page.getByText('טיימר בהתקן וברירת מחדל').click();
  let reads = 0;
  await page.route('**/devices/*/timer', route =>
    route.request().method() === 'GET'
      ? route.fulfill({ json: { verified: true, timers: [{ delay: ++reads === 1 ? 17 : 12 }] } })
      : route.continue(),
  );
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await page.getByText('כ־17 דקות לטיימר בהתקן').waitFor();
  await page.evaluate(() => {
    const wall = Date.now;
    Date.now = () => wall() - 3600000;
  });
  await page.getByText('כ־12 דקות לטיימר בהתקן').waitFor();
  assert.equal(reads, 2);
  await button('הפעל טיימר').click();
  await page.locator('#notice').getByText('מצב הטיימר נקרא מההתקן').waitFor();
  assert.deepEqual(actions.at(-1).body, { minutes: 30 });
  const download = page.waitForEvent('download');
  await button('ייצוא גיבוי').click();
  assert.equal((await download).suggestedFilename(), 'lighting-backup.json');
  await restoreLighting(page, actions);
}

/** Names a device, deletes its schedule and restores a backup in the page as the gateway shows it. */
/** Restores the profiles and the schedules of the lamp from a file. */
async function restoreLighting(page, actions) {
  const saved = { version: 1, profiles: [profile], schedules: lightingRules };
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(saved)) });
  await answerQuestion(page, 'להחליף פרופילים ותזמונים מקומיים בנתוני הגיבוי?', 'אישור');
  await page.locator('#notice').getByText('הגיבוי שוחזר').waitFor();
  assert.deepEqual(actions.at(-1).body, saved);
}

async function openSwitcher(page, tab) {
  await page.getByRole('navigation', { name: 'מסכי Switcher' }).getByRole('button', { name: tab }).click();
}
async function restoreSwitcher(page, saved) {
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(saved)) });
}
async function manageSwitcher(page, actions) {
  const button = name => page.getByRole('button', { name, exact: true });
  await openSwitcher(page, 'תזמונים');
  await button('מחק').first().click();
  await answerQuestion(page, 'למחוק את התזמון 07:30–08:00 מהמכשיר?', 'אישור');
  await page.getByRole('status').filter({ hasText: 'אומת' }).waitFor();
  assert.equal(actions.at(-1).method, 'DELETE');
  await openSwitcher(page, 'הגדרות');
  await page.getByLabel('שם לתצוגה').fill('מתג מטבח');
  await button('שמירה').click();
  await page.getByRole('status').filter({ hasText: 'ההגדרות נשמרו' }).waitFor();
  assert.equal(actions.at(-1).body.alias, 'מתג מטבח');
  const saved = { version: 1, devices: [{ id: plug.id, alias: 'שם קודם', room: '', favorite: false }] };
  await restoreSwitcher(page, saved);
  await answerQuestion(page, 'לשחזר שמות, חדרים, מועדפים והעדפות תצוגה?', 'אישור');
  await page.getByRole('status').filter({ hasText: 'שוחזרו העדפות' }).waitFor();
  assert.deepEqual(actions.at(-1).body, saved);
}
const crowd = {
  ...snapshot,
  devices: Array.from({ length: 6 }, (_, index) => ({
    ...plug,
    id: String(index + 1).padStart(24, '0'),
    name: 'שקע ' + (index + 1),
    favorite: index === 0 ? 1 : 0,
    state: index === 1 ? 'on' : 'off',
    watts: index === 1 ? 1200 : 0,
  })),
};
/** A house with more devices than one look takes in has a search and a filter. */
async function findSwitcher(page) {
  const card = number => page.getByRole('heading', { name: 'שקע ' + number });
  const search = page.getByRole('searchbox', { name: 'חיפוש מכשיר או חדר' });
  await search.fill('שקע 3');
  await card(1).waitFor({ state: 'hidden' });
  await card(3).waitFor();
  await search.fill('');
  const filter = name => page.getByRole('group', { name: 'סינון מכשירים' }).getByRole('button', { name }).click();
  await filter('מועדפים');
  await card(2).waitFor({ state: 'hidden' });
  await card(1).waitFor();
  await filter('פעילים');
  await card(1).waitFor({ state: 'hidden' });
  await card(2).waitFor();
  const now = page.getByRole('region', { name: 'עכשיו בבית' });
  assert.match(await now.innerText(), /1,200 W[^]*1 מתוך 6 פעילים/);
}
async function scheduleSwitcher(page, actions, agree) {
  const button = name => page.getByRole('button', { name, exact: true });
  const editor = page.getByRole('heading', { name: /^(?:עריכת תזמון|תזמון חדש)$/ });
  const save = async (start, end) => {
    await page.getByLabel('שעת הפעלה').fill(start);
    await page.getByLabel('שעת כיבוי').fill(end);
    await button('שמירה במכשיר').click();
    await editor.waitFor({ state: 'hidden' });
  };
  // The filter of a crowded house does not hide the only device.
  await page
    .getByRole('button', { name: /^תזמונים/ })
    .last()
    .click();
  await page.getByText('חד־פעמי', { exact: false }).waitFor();
  await page.getByRole('switch', { name: 'תזמון 07:30 עד 08:00' }).first().click();
  await page.getByRole('status').filter({ hasText: 'אומת' }).waitFor();
  assert.deepEqual(actions.at(-1).body, { revision, enabled: false });
  await button('ערוך').click();
  await save('09:10', '10:10');
  assert.equal(actions.at(-1).method, 'PUT');
  assert.deepEqual(actions.at(-1).body, { revision, start: '09:10', end: '10:10', days: [0] });
  await button('תזמון חדש').click();
  assert.equal(await button('שמירה במכשיר').isDisabled(), true);
  await page.getByRole('group', { name: 'ימים', exact: true }).getByRole('button', { name: 'ב׳', exact: true }).click();
  await save('11:10', '12:10');
  assert.equal(actions.at(-1).method, 'POST');
  assert.deepEqual(actions.at(-1).body, { revision, start: '11:10', end: '12:10', days: [0] });
  await button('שכפל').click();
  await page.getByLabel('שעת כיבוי').fill('08:30');
  await page.getByText('השעות חופפות לתזמון פעיל אחר במכשיר.').waitFor();
  await button('סגירה').click();
  await page.getByRole('button', { name: /07:30.*מתג בדיקה/ }).click();
  await page.getByRole('heading', { name: 'עריכת תזמון' }).waitFor();
  await button('סגירה').click();
  await button('מחק').first().click();
  await agree('למחוק את התזמון 07:30–08:00 מהמכשיר?');
  await page.getByRole('status').filter({ hasText: 'אומת' }).waitFor();
  assert.equal(actions.at(-1).method, 'DELETE');
}
async function photographEnergy(page) {
  const size = page.viewportSize();
  for (const [width, height] of [
    [1200, 900],
    [390, 844],
  ])
    for (const theme of ['light', 'dark']) {
      await page.setViewportSize({ width, height });
      await page.evaluate(theme => (document.documentElement.dataset.theme = theme), theme);
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${process.env.HOMEHUB_ENERGY_SCREENSHOTS}/${width}-${theme}.png` });
    }
  await page.setViewportSize(size);
}
async function exerciseSwitcher(page, clients, actions) {
  const button = name => page.getByRole('button', { name, exact: true });
  // The notice of the action before stays on the page, so the new request itself is waited for.
  const agree = async question => {
    const before = actions.length;
    await answerQuestion(page, question, 'אישור');
    while (actions.length === before) await page.waitForTimeout(20);
  };
  for (const client of clients) client.destroy();
  await page.getByRole('status').filter({ hasText: 'מידע ישן' }).waitFor();
  await page.getByRole('status').filter({ hasText: 'מחובר' }).waitFor();
  let summaries = 0;
  await page.route('**/api/summary', route =>
    ++summaries === 1 ? route.fulfill({ status: 503 }) : route.fulfill({ json: { result: 'ready' } }),
  );
  const missing = { ...snapshot, devices: [{ ...plug, schedule_summary: null }] };
  await page.evaluate(value => window.capturedStreams.at(-1).message({ data: JSON.stringify(value) }), missing);
  const warning = page.getByText(/רענון פרטי המכשירים נכשל/);
  await warning.waitFor();
  await page.evaluate(value => {
    const wall = Date.now,
      elapsed = performance.now.bind(performance);
    Date.now = () => wall() - 3600000;
    performance.now = () => elapsed() + 31000;
    window.capturedStreams.at(-1).message({ data: JSON.stringify(value) });
  }, missing);
  await warning.waitFor({ state: 'hidden' });
  assert.equal(summaries, 2);
  await page.evaluate(value => window.capturedStreams.at(-1).message({ data: JSON.stringify(value) }), snapshot);
  const delayed = { ...snapshot, devices: [{ ...plug, alias: 'מכשיר מחיבור ישן' }] };
  await page.evaluate(value => {
    window.capturedStreams[0].message({ data: JSON.stringify(value) });
    window.capturedStreams[1].error();
  }, delayed);
  assert.equal(await page.getByRole('heading', { name: 'מכשיר מחיבור ישן' }).count(), 0);
  assert.equal(await button('הפעלה').isEnabled(), true);

  await page.evaluate(value => window.capturedStreams.at(-1).message({ data: JSON.stringify(value) }), crowd);
  await findSwitcher(page);
  await page.evaluate(value => window.capturedStreams.at(-1).message({ data: JSON.stringify(value) }), snapshot);
  await scheduleSwitcher(page, actions, agree);

  await openSwitcher(page, 'מכשירים');
  const beforeReport = actions.length;
  await page.getByRole('button', { name: /^צריכת חשמל/ }).click();
  const energy = page.getByRole('dialog');
  await energy.getByText('1.25 קוט״ש', { exact: true }).waitFor();
  assert.equal(await energy.getByRole('button', { name: '30 יום' }).getAttribute('aria-pressed'), 'true');
  assert.equal(await energy.locator('tbody tr').count(), 30);
  // The four periods share the whole width of the window.
  const spans = await energy.locator('.energy-period').evaluate(row => ({
    row: row.clientWidth,
    panel: row.parentElement.clientWidth,
    buttons: [...row.children].map(button => button.offsetWidth),
  }));
  assert.ok(spans.panel - spans.row <= 2, JSON.stringify(spans));
  assert.ok(Math.max(...spans.buttons) - Math.min(...spans.buttons) <= 2, JSON.stringify(spans));
  assert.ok(spans.buttons.reduce((sum, width) => sum + width, 0) > spans.row * 0.9, JSON.stringify(spans));
  if (process.env.HOMEHUB_ENERGY_SCREENSHOTS) await photographEnergy(page);
  const chart = energy.locator('.energy-chart');
  const beforeHeight = (await energy.boundingBox()).height;
  await energy.getByRole('button', { name: '7 ימים' }).click();
  assert.ok(await chart.isVisible());
  await energy.getByText('2.75 קוט״ש', { exact: true }).waitFor();
  assert.ok(Math.abs((await energy.boundingBox()).height - beforeHeight) < 2);
  await energy.getByText('פירוט לפי ימים', { exact: true }).click();
  assert.equal(await energy.locator('tbody tr').count(), 7);
  assert.equal(await energy.getByText('אין נתונים', { exact: true }).count(), 6);
  await energy.getByRole('button', { name: '24 שעות' }).click();
  await energy.locator('tbody tr').nth(23).waitFor({ state: 'attached' });
  await energy.getByRole('button', { name: '30 יום' }).click();
  await energy.locator('tbody tr').nth(29).waitFor({ state: 'attached' });
  await energy.getByRole('button', { name: 'תאריכים' }).click();
  await energy.getByLabel('מתאריך', { exact: true }).fill('2026-12-30');
  await energy.getByLabel('עד תאריך', { exact: true }).fill('2026-12-31');
  await energy.getByRole('button', { name: 'הצגה', exact: true }).click();
  await energy.locator('tbody tr').nth(2).waitFor({ state: 'detached' });
  assert.equal(await energy.locator('tbody tr').count(), 2);
  await energy.getByRole('button', { name: 'מחיר אישי' }).click();
  await energy.getByLabel('תעריף לקוט״ש בשקלים').fill('1.5');
  await energy.locator('output').filter({ hasText: '1.88' }).waitFor();
  await energy.getByRole('button', { name: 'חזרה לתעריף הביתי' }).click();
  await energy.getByText('יעד צריכה חודשי', { exact: true }).click();
  const budget = energy.getByLabel('יעד בקוט״ש לשקע הזה');
  await budget.fill('1');
  await energy.getByText(/הגעתם ליעד/).waitFor();
  await budget.fill('2');
  assert.equal(await energy.getByRole('progressbar').getAttribute('max'), '2');
  assert.equal(await energy.locator('tbody tr').count(), 2);
  await budget.fill('');
  await energy.getByText(/התראת צריכה ממושכת/).click();
  await energy.getByLabel('סף הספק').selectOption('500');
  await energy.getByLabel('משך רצוף').selectOption('15');
  await energy.getByText(/התראת צריכה ממושכת · 500/).waitFor();
  await energy.getByLabel('סף הספק').selectOption('0');
  await button('סגירה').click();
  assert.equal(actions.length, beforeReport);
  await button('הפעלה ל־15 דק׳').click();
  await page.getByRole('status').filter({ hasText: 'אומת' }).waitFor();
  assert.deepEqual(actions.at(-1).body, { on: true, minutes: 15 });
  await button('הפעלה לזמן אחר').click();
  const timers = actions.length;
  await button('הפעלה עם טיימר').click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  while (actions.length === timers) await page.waitForTimeout(20);
  assert.deepEqual(actions.at(-1).body, { on: true, minutes: 30 });
  await page.getByRole('status').filter({ hasText: 'אומת' }).waitFor();
  await page.getByRole('button', { name: /^כיבוי אוטומטי/ }).click();
  await page.getByText('כרגע השקע נכבה 30 דק׳', { exact: false }).waitFor();
  await page.getByLabel('דקות מהדלקה').fill('60');
  await button('שמירה בשקע').click();
  await page.getByRole('status').filter({ hasText: 'אומת' }).waitFor();
  assert.deepEqual(actions.at(-1).body, { minutes: 60, expected_seconds: 1800 });
  await button('סגירה').click();
  await button('שם וחדר').click();
  assert.equal(await page.getByLabel('שם לתצוגה').evaluate(input => input === document.activeElement), true);
  await page.getByLabel('שם לתצוגה').fill('מתג מטבח');
  await page.getByLabel('חדר', { exact: true }).fill('מטבח');
  await button('שמירה').click();
  await page.getByRole('status').filter({ hasText: 'ההגדרות נשמרו' }).waitFor();
  assert.deepEqual(actions.at(-1).body, { alias: 'מתג מטבח', room: 'מטבח' });

  await openSwitcher(page, 'מכשירים');
  await button('פעולה ממתינה לבדיקה').click();
  const lines = page.locator('.log-day li');
  await lines.filter({ hasText: 'כיבוי אוטומטי · אחרי 30 דק׳' }).waitFor();
  await lines.filter({ hasText: 'ידני: לחצן המתג או אפליקציה אחרת' }).waitFor();
  await lines.filter({ hasText: 'מקור לא ידוע' }).waitFor();
  await lines.filter({ hasText: 'HomeHub במחשב זה' }).waitFor();
  await lines.filter({ hasText: 'HomeHub במחשב הבית' }).waitFor();
  await lines.filter({ hasText: 'HomeHub במחשב אחר' }).waitFor();
  await page.getByText('היומן משותף לכל מחשבי הבית', { exact: false }).waitFor();
  assert.equal(await lines.count(), 7);
  if (process.env.HOMEHUB_SWITCHER_LOG_SCREENSHOT)
    await page.screenshot({ path: process.env.HOMEHUB_SWITCHER_LOG_SCREENSHOT, fullPage: true });
  await page.getByLabel('סינון לפי מקור').selectOption('schedule');
  await lines.filter({ hasText: 'תזמון ששמור במתג · אחרי 45 דק׳' }).waitFor();
  assert.equal(await lines.count(), 1);
  await page.getByLabel('סינון לפי מקור').selectOption('');
  const log = page.waitForEvent('download');
  await button('ייצוא יומן').click();
  assert.equal((await log).suggestedFilename(), 'switcher-history.json');
  await button('סגירה לאחר בדיקה').click();
  await agree('לסגור את ההתראה לאחר בדיקת המכשיר?');
  await page.getByRole('status').filter({ hasText: 'ההתראה נסגרה' }).waitFor();
  assert.equal(actions.at(-1).path, '/api/alerts/91');

  await openSwitcher(page, 'הגדרות');
  await page.getByText('fixture', { exact: false }).first().waitFor();
  const diagnostics = page.waitForEvent('download');
  await button('הורדת דוח').click();
  assert.equal((await diagnostics).suggestedFilename(), 'switcher-diagnostics.json');
  const backup = page.waitForEvent('download');
  await button('הורדת גיבוי').click();
  assert.equal((await backup).suggestedFilename(), 'switcher-backup.json');
  const devices = [{ id: plug.id, alias: 'שם היסטורי', room: 'מטבח', favorite: true }];
  await restoreSwitcher(page, { version: 1, devices, display: { theme: 'dark', filter: 'all' } });
  await agree('לשחזר שמות, חדרים, מועדפים והעדפות תצוגה?');
  await page.getByRole('status').filter({ hasText: 'שוחזרו העדפות' }).waitFor();
  assert.deepEqual(actions.at(-1).body, { version: 1, devices });
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
}

test(
  'Lighting and Switcher render on loopback and mounted HTTPS and recover freshness without replaying writes',
  { timeout: 120000 },
  async t => {
    assert.ok(process.env.PLAYWRIGHT_PATH, 'Set PLAYWRIGHT_PATH to the installed Playwright entry.');
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
    const workspace = await testWorkspace(t, 'device-ui');
    const cert = await testCertificate(workspace);
    const key = await readFile(join(workspace, 'lan-key.pem'));
    const apps = ['lighting', 'switcher'];
    for (const app of apps) await run(process.execPath, ['scripts/build-device-web.mts', app, join(workspace, app)]);
    // The cloud site shows the gateway in a frame from another origin. Its sandbox suppresses confirm().
    const cloudPage = await readFile('cloud-web/index.html', 'utf8');
    const sandbox = /<iframe id="gateway"[^>]* sandbox="([^"]+)"/.exec(cloudPage)[1];
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
    t.after(() => browser.close());
    for (const app of apps)
      await t.test(app, async () => {
        let reachable = true;
        const clients = new Set();
        const actions = [];
        const socketPath = '/api/events';
        function handle(req, res) {
          const url = new URL(req.url, 'http://127.0.0.1');
          const path = url.pathname.replace(new RegExp('^/apps/' + app + '/'), '/');
          const json = (body, status = 200) =>
            res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
          if (app === 'switcher' && path === socketPath) {
            if (!reachable) return json({}, 503);
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write('data: ' + JSON.stringify(snapshot) + '\n\n');
            clients.add(res);
            res.once('close', () => clients.delete(res));
            return;
          }
          if (path.startsWith('/api/')) {
            if (req.method !== 'GET') {
              const chunks = [];
              req.on('data', part => chunks.push(part));
              req.on('end', () => {
                const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
                actions.push({ path, body, method: req.method });
                const outcome = { state: 'verified', code: 'verified', retryable: false };
                if (path.endsWith('/auto-shutdown')) return json({ result: 'verified', seconds: body.minutes * 60 });
                if (path.endsWith('/timer')) return json({ timers: [], verified: true });
                if (app === 'switcher' && path === '/api/backup') return json({ restored: 1 });
                json(
                  app === 'lighting'
                    ? { status: 'verified', state: lamp.state, outcome }
                    : { result: 'verified', outcome },
                );
              });
              return;
            }
            if (path === '/api/lighting/overview') return reachable ? json(lamp) : json({}, 503);
            if (path.endsWith('/energy')) {
              const week = url.searchParams.get('period') === 'week';
              const period = url.searchParams.get('period');
              const interval = period === 'day' ? 3600 : 86400;
              const until = 1800000000;
              const budgetRange = period === 'custom' && url.searchParams.get('start') === '2026-12-01';
              const count = budgetRange ? 31 : week ? 7 : period === 'month' ? 30 : period === 'custom' ? 2 : 24;
              if (
                period === 'custom' &&
                ((!budgetRange && url.searchParams.get('start') !== '2026-12-30') ||
                  url.searchParams.get('end') !== '2026-12-31')
              )
                return json({}, 422);
              return json({
                until,
                rate: 0.6352,
                cost: 0.794,
                today: '2026-12-31',
                earliest: '2025-12-31',
                interval,
                series: Array.from({ length: count }, (_, i) => ({
                  at: until - (count - i) * interval,
                  kwh: i === 0 ? (week ? 2.75 : 1.25) : null,
                  seconds: i === 0 ? 3600 : 0,
                  peak: i === 0 ? 2000 : null,
                })),
              });
            }
            if (path.endsWith('/schedules'))
              return json({ items: [weeklySlot, oneTimeSlot], revision, read_at: Date.now() / 1000 });
            if (path.endsWith('/timer')) return json({ timers: [], verified: true });
            if (path.endsWith('/auto-shutdown')) return json({ seconds: plug.auto_seconds });
            if (path === '/api/history') return json({ events: told, shared: true });
            if (path === '/api/diagnostics')
              return json({
                version: 'fixture',
                aioswitcher: 'test',
                ready: true,
                discovery_restarts: 2,
                storage_error: false,
                alerts: 1,
                devices: [plug],
              });
            if (path.endsWith('/backup'))
              return json({ version: 1, devices: [plug], profiles: [profile], schedules: lightingRules });
            return json({});
          }
          if (path === '/cloud')
            return res
              .writeHead(200, { 'Content-Type': 'text/html' })
              .end(
                `<iframe src="${url.searchParams.get('app')}" sandbox="${sandbox}" width="350" height="800"></iframe>`,
              );
          const asset = path === '/' ? 'index.html' : path.slice(1);
          if (!/^(?:index\.html|assets\/[\w.-]+|lamp\.svg|lighting\.webmanifest)$/.test(asset))
            return res.writeHead(404).end();
          const type = {
            html: 'text/html',
            js: 'text/javascript',
            css: 'text/css',
            svg: 'image/svg+xml',
            woff2: 'font/woff2',
            webmanifest: 'application/manifest+json',
          }[asset.split('.').at(-1)];
          // The gateway marks every page it mounts with the signed-in account's role.
          const mark = asset === 'index.html' && url.pathname.startsWith('/apps/');
          void readFile(join(workspace, app, asset)).then(
            bytes =>
              res
                .writeHead(200, { 'Content-Type': type })
                .end(
                  mark
                    ? bytes
                        .toString('utf8')
                        .replace('</head>', '<meta name="homehub-gateway-role" content="control"></head>')
                    : bytes,
                ),
            () => res.writeHead(404).end(),
          );
        }
        const local = createServer(handle);
        const secure = secureServer({ cert, key }, handle);
        const localPort = await listen(local);
        const securePort = await listen(secure);
        const contexts = [];
        try {
          for (const https of [false, true]) {
            const context = await browser.newContext({
              ignoreHTTPSErrors: https,
              viewport: https ? { width: 390, height: 844 } : { width: 1280, height: 850 },
            });
            contexts.push(context);
            const page = await context.newPage();
            const errors = [];
            let wire;
            page.on('pageerror', error => errors.push(error.message));
            if (app === 'lighting')
              await page.routeWebSocket('**/api/events', socket => {
                wire = socket;
                if (reachable) socket.send(JSON.stringify(lamp));
                else void socket.close();
              });
            if (app === 'switcher' && !https)
              await page.addInitScript(() => {
                window.capturedStreams = [];
                window.EventSource = class extends EventSource {
                  constructor(url) {
                    super(url);
                    this.callbacks = {};
                    window.capturedStreams.push(this.callbacks);
                  }
                  set onmessage(handler) {
                    if (handler) this.callbacks.message = handler;
                    super.onmessage = handler;
                  }
                  set onerror(handler) {
                    if (handler) this.callbacks.error = handler;
                    super.onerror = handler;
                  }
                };
              });
            await page.goto(https ? `https://localhost:${securePort}/apps/${app}/` : `http://127.0.0.1:${localPort}/`);
            const path = await page.locator('link[rel=icon]').getAttribute('href');
            assert.equal(path, app === 'switcher' ? './assets/favicon.svg' : './lamp.svg');
            const icon = await page.request.get(new URL(path, page.url()).href);
            assert.equal(icon.status(), 200);
            assert.match(icon.headers()['content-type'], /^image\/svg\+xml/);
            assert.equal(
              await page.locator('script[blocking="render"]').getAttribute('src'),
              './assets/presentation.js',
            );
            const name = page.getByRole('heading', { name: app === 'lighting' ? lamp.name : plug.name });
            await name.waitFor();
            assert.equal(await page.locator('html').getAttribute('dir'), 'rtl');
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            const header = page.locator('.app-header');
            const homeLink = header.getByRole('link', { name: 'דף הבית' });
            // Every application opens light; the header offers the dark mode.
            const themeButton = header.getByRole('button', { name: 'מצב כהה' });
            assert.equal(await homeLink.getAttribute('href'), https ? '/' : '/home');
            assert.equal(await homeLink.locator('svg').count(), 1);
            assert.equal(await themeButton.locator('svg').count(), 1);
            const homeBox = await homeLink.boundingBox();
            const themeBox = await themeButton.boundingBox();
            assert.ok(
              homeBox.x > themeBox.x && Math.abs(homeBox.y - themeBox.y) < 2,
              'RTL header places home on the right and theme on the left',
            );
            if (app === 'lighting') {
              await header.getByRole('heading', { name: 'תאורה', exact: true }).waitFor();
              for (const label of ['שליטה', 'פרופילים', 'תזמונים', 'הגדרות'])
                assert.equal(await header.getByRole('button', { name: label, exact: true }).locator('svg').count(), 1);
              await header.getByRole('status').filter({ hasText: 'מחובר' }).waitFor();
              assert.equal(await page.locator('#fixture').count(), 0);
              await page.getByRole('button', { name: profile.name }).first().waitFor();
              const initialActions = actions.length;
              const power = page.getByRole('button', { name: 'הדלקת הכול', exact: true });
              const profiles = header.getByRole('button', { name: 'פרופילים', exact: true });
              const control = header.getByRole('button', { name: 'שליטה', exact: true });
              for (const theme of ['light', 'dark']) {
                if (theme === 'dark') await themeButton.click();
                await assertPrimaryContrast(page, power);
                await profiles.click();
                const newProfile = page.getByRole('button', { name: 'פרופיל חדש', exact: true });
                // Whoever controls the lamp keeps its profiles from every address.
                await assertPrimaryContrast(page, newProfile);
                await control.click();
              }
              await header.getByRole('button', { name: 'מצב בהיר' }).click();
              assert.equal(actions.length, initialActions, 'style tests must not send device commands');
            } else {
              // One device needs no search. Its alert is counted on the tab of the log.
              assert.equal(await page.getByRole('searchbox').count(), 0);
              for (const label of ['מכשירים', 'תזמונים', 'יומן', 'הגדרות'])
                assert.equal(await header.getByRole('button', { name: label }).locator('svg').count(), 1);
              await header.getByLabel('1 ממתינות לבדיקה').waitFor();
              await page.getByRole('region', { name: 'עכשיו בבית' }).getByText('הכול כבוי').waitFor();
            }
            // Both directions of the header toggle; the rest of the test runs in the light default.
            await themeButton.click();
            assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
            await header.getByRole('button', { name: 'מצב בהיר' }).click();
            assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
            if (!https) {
              const action = page.getByRole('button', {
                name: app === 'lighting' ? 'כיבוי הכול' : 'הפעלה',
                exact: true,
              });
              await action.click();
              await page.getByRole('status').filter({ hasText: 'אומת' }).first().waitFor();
              reachable = false;
              if (app === 'lighting') await wire.close();
              else for (const client of clients) client.destroy();
              await page.getByRole('status').filter({ hasText: 'מידע ישן' }).waitFor();
              assert.equal(await action.isDisabled(), true);
              reachable = true;
              await page.getByRole('status').filter({ hasText: 'מחובר' }).waitFor();
              assert.equal(actions.length, 1);
              const expected =
                app === 'lighting' ? { main_power: false, ambient_power: false, transition_ms: 0 } : { on: true };
              assert.deepEqual(actions[0].body, expected);
              if (app === 'lighting') await exerciseLighting(page, actions);
              else await exerciseSwitcher(page, clients, actions);
            } else {
              await header.getByRole('button', { name: 'תזמונים', exact: true }).click();
              await page
                .getByText(app === 'lighting' ? 'דורש שרת HomeHub פעיל' : 'התזמונים נשמרים ומופעלים במכשיר', {
                  exact: false,
                })
                .waitFor();
              const cloud = `http://127.0.0.1:${localPort}/cloud?app=` + encodeURIComponent(page.url());
              await page.goto(cloud);
              const frame = page.frameLocator('iframe');
              if (app === 'lighting') {
                await frame.getByRole('button', { name: 'תזמונים', exact: true }).click();
                await deleteLightingSchedule(frame, actions);
                await keepLightingProfile(frame, actions);
                await frame.getByRole('button', { name: 'הגדרות', exact: true }).click();
                await restoreLighting(frame, actions);
              } else await manageSwitcher(frame, actions);
            }
            assert.deepEqual(errors, []);
            await context.close();
          }
        } finally {
          await Promise.all(contexts.map(context => context.close()));
          for (const server of [local, secure]) {
            server.closeAllConnections();
            server.close();
          }
        }
      });
  },
);

// Real CSS and pointer handling, without requiring a camera or a live stream.
test(
  'mixed-size Camera tiles pack, reorder and resize without recreating their videos',
  { timeout: 20000 },
  async t => {
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
    const [palette, base, archiveStyle, style, layoutSource, reorderSource, pointerSource] = await Promise.all(
      [
        'shared/ui/presentation.css',
        'shared/ui/base.css',
        'shared/ui/camera-archive.css',
        'apps/camera/public/style.css',
        'apps/camera/public/camera-layout.js',
        'apps/camera/public/camera-reorder.js',
        'shared/ui/pointer-reorder.js',
      ].map(file => readFile(file, 'utf8')),
    );
    const moduleUrl = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
    const layoutUrl = moduleUrl(layoutSource);
    const reorderUrl = moduleUrl(
      reorderSource.replace("'./pointer-reorder.js'", JSON.stringify(moduleUrl(pointerSource))),
    );
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent(`<!doctype html><html dir="rtl"><head><meta name="viewport" content="width=device-width, initial-scale=1">
    <style>${palette}\n${base}\n${archiveStyle}\n${style}</style></head><body><main class="cameras-main"><section class="camera-grid" data-columns="auto">${Array.from(
      'abcdef',
      id =>
        `<article class="camera-card" data-id="${id}" data-size="${id === 'a' ? 'large' : 'regular'}"><div class="tile-screen">
        <div class="video-layer"><video></video></div><h2 class="tile-name">${id}</h2></div></article>`,
    ).join('')}
    </section></main></body></html>`);
    await page.addScriptTag({
      type: 'module',
      content: `
    import { bindCameraLayout } from ${JSON.stringify(layoutUrl)};
    import { bindCameraReorder } from ${JSON.stringify(reorderUrl)};
    const grid = document.querySelector('.camera-grid');
    const layout = window.layout = bindCameraLayout(grid);
    const cards = new Map([...grid.children].map(card => [card.dataset.id, card]));
    let order = [...cards.keys()];
    function paint(ids) {
      ids.forEach((id, i) => {
        const card = cards.get(id), reference = grid.children[i] || null;
        if (card !== reference) {
          if (grid.moveBefore) grid.moveBefore(card, reference); else grid.insertBefore(card, reference);
        }
      });
      layout.update();
    }
    window.commitCount = 0;
    bindCameraReorder(grid, { enabled: () => true,
      commit(ids) { order = ids; window.committed = ids; window.commitCount++; paint(ids); } });
    layout.update();
  `,
    });
    const tile = id => page.locator(`[data-id="${id}"]`);
    const rect = id => tile(id).boundingBox();
    const indicator = page.locator('.camera-reorder-indicator');
    async function checkIndicator(id, covered = false) {
      await indicator.waitFor({ state: 'visible' });
      const target = await rect(id),
        marker = await indicator.boundingBox();
      for (const key of ['x', 'y', 'width', 'height']) near(marker[key], target[key]);
      assert.equal(await indicator.evaluate(el => getComputedStyle(el).pointerEvents), 'none');
      assert.ok(
        await indicator.evaluate(
          el =>
            Number(getComputedStyle(el).zIndex) >
            Number(getComputedStyle(document.querySelector('.camera-drag-preview')).zIndex),
        ),
      );
      assert.equal(await indicator.textContent(), 'יעד העברה');
      if (covered) {
        // Test the painted frame itself, not just the target class: a full-size
        // floating source used to obscure the target's negative-offset outline.
        const x = Math.round(target.x + target.width * 0.35),
          y = Math.ceil(target.y + 1);
        const preview = await page.locator('.camera-drag-preview').boundingBox();
        assert.ok(x > preview.x && x < preview.x + preview.width && y > preview.y && y < preview.y + preview.height);
        const png = await page.screenshot({ clip: { x, y, width: 1, height: 1 } });
        const pixel = await page.evaluate(
          async src => {
            const image = new Image();
            image.src = src;
            await image.decode();
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 1;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(image, 0, 0, 1, 1);
            return Array.from(ctx.getImageData(0, 0, 1, 1).data);
          },
          'data:image/png;base64,' + png.toString('base64'),
        );
        assert.deepEqual(pixel, [255, 220, 156, 255]);
      }
    }
    const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1, `${actual} should equal ${expected}`);
    const columns = count =>
      page.waitForFunction(count => {
        const grid = document.querySelector('.camera-grid');
        return (
          grid.hasAttribute('data-packed') &&
          getComputedStyle(grid).gridTemplateColumns.split(' ').length === count &&
          Number(grid.querySelector('[data-id=a]').style.getPropertyValue('--camera-span')) === Math.min(2, count)
        );
      }, count);
    await columns(3);
    const originalVideo = await tile('a').locator('video').elementHandle();
    const a = await rect('a'),
      b = await rect('b'),
      c = await rect('c');
    near(a.y, b.y);
    near(b.x, c.x);
    near(c.y, b.y + b.height + 12);
    near(a.height, b.height * 2 + 12);
    near(a.width, b.width * 2 + 12);
    assert.ok(b.x < a.x, 'RTL places the regular cameras to the left');
    await page.mouse.move(c.x + c.width * 0.35, c.y + c.height * 0.35);
    await page.mouse.down();
    await page.locator('.camera-drag-preview').waitFor();
    await page.mouse.move(b.x + b.width * 0.35, b.y + b.height * 0.35);
    await page.waitForFunction(() => document.querySelector('.reorder-target')?.dataset.id === 'b');
    assert.equal(await tile('b').getAttribute('class'), 'camera-card reorder-target');
    await checkIndicator('b', true);
    assert.equal(await page.locator('.camera-card').nth(1).getAttribute('data-id'), 'b');
    await page.mouse.up();
    await page.waitForFunction(() => window.committed?.[1] === 'c');
    near((await rect('c')).y, b.y);
    near((await rect('b')).y, c.y);
    // Boundary jitter between a large tile and two small tiles must never repack
    // the grid; an ambiguous drop cancels, and only a clear drop commits once.
    const originalOrder = await page.locator('.camera-card').evaluateAll(cards => cards.map(card => card.dataset.id));
    const originalRects = await Promise.all(originalOrder.map(rect));
    const left = await rect('c'),
      big = await rect('a');
    async function startDrag(id) {
      const bounds = await rect(id);
      await page.mouse.move(bounds.x + bounds.width * 0.35, bounds.y + bounds.height * 0.35);
      await page.mouse.down();
      await page.locator('.camera-drag-preview').waitFor();
    }
    async function unchanged() {
      assert.deepEqual(
        await page.locator('.camera-card').evaluateAll(cards => cards.map(card => card.dataset.id)),
        originalOrder,
      );
      assert.deepEqual(await Promise.all(originalOrder.map(rect)), originalRects);
      assert.equal(await page.evaluate(() => window.commitCount), 1);
    }
    for (const id of ['a', 'c']) {
      await startDrag(id);
      for (const offset of [-2, 1, 4, 7, 10, 13, 10, 7, 4, 1]) {
        await page.mouse.move(left.x + left.width + offset, left.y + left.height * 0.4);
        await page.waitForTimeout(25);
        await unchanged();
      }
      await page.mouse.move(left.x + left.width + 6, left.y + left.height * 0.4);
      await page.mouse.up();
      await unchanged();
      assert.equal(await page.locator('.reorder-target, .camera-drag-preview, .camera-reorder-indicator').count(), 0);
    }
    await startDrag('c');
    await page.mouse.move(big.x + big.width * 0.4, big.y + big.height * 0.4);
    await page.locator('[data-id=a].reorder-target').waitFor();
    await checkIndicator('a');
    await unchanged();
    await page.keyboard.press('Escape');
    await page.mouse.up();
    assert.equal(await indicator.count(), 0);
    await unchanged();
    // Grow a second tile; four smaller ones backfill the two enlarged tiles.
    await tile('c').evaluate(card => {
      card.dataset.size = 'large';
      window.layout.update();
    });
    const [aa, cc, bb, dd, ee, ff] = await Promise.all(['a', 'c', 'b', 'd', 'e', 'f'].map(rect));
    near(bb.y, aa.y);
    near(dd.y + dd.height, aa.y + aa.height);
    near(ee.y, cc.y);
    near(ff.y + ff.height, cc.y + cc.height);
    near(cc.y, aa.y + aa.height + 12);
    // Moving one enlarged tile above another changes their priority and geometry.
    async function dragBefore(fromId, toId) {
      const from = await rect(fromId),
        to = await rect(toId);
      await page.mouse.move(from.x + from.width * 0.35, from.y + from.height * 0.35);
      await page.mouse.down();
      await page.locator('.camera-drag-preview').waitFor();
      await page.mouse.move(to.x + to.width * 0.35, to.y + to.height * 0.35);
      await page.waitForFunction(id => document.querySelector('.reorder-target')?.dataset.id === id, toId);
      assert.equal(await page.locator('.camera-card').first().getAttribute('data-id'), toId);
      await page.mouse.up();
      await page.waitForFunction(id => window.committed?.[0] === id, fromId);
    }
    await dragBefore('c', 'a');
    near((await rect('c')).y, aa.y);
    await dragBefore('a', 'c');
    near((await rect('a')).y, aa.y);
    await page.setViewportSize({ width: 1600, height: 900 });
    await columns(4);
    await page.waitForFunction(
      () => document.querySelector('[data-id=c]').style.getPropertyValue('--camera-row') === '1',
    );
    near((await rect('a')).y, (await rect('c')).y);
    await page.setViewportSize({ width: 390, height: 840 });
    await columns(1);
    const mobile = await rect('a');
    near((await rect('c')).width, mobile.width);
    near((await rect('c')).y, mobile.y + mobile.height + 10);
    assert.equal(await tile('a').getAttribute('data-size'), 'large');
    await page.setViewportSize({ width: 1280, height: 900 });
    await columns(3);
    // Room headings form barriers; an empty slot cannot pull in a different room.
    await page.evaluate(() => {
      const grid = document.querySelector('.camera-grid');
      for (const id of ['a', 'c']) {
        const heading = document.createElement('h2');
        heading.className = 'camera-room-heading';
        heading.textContent = 'Room ' + id;
        grid.insertBefore(heading, grid.querySelector(`[data-id=${id}]`));
      }
      window.layout.update();
    });
    const heading = await page.locator('.camera-room-heading').nth(1).boundingBox();
    assert.ok(heading.y >= (await rect('a')).y + (await rect('a')).height);
    assert.ok((await rect('b')).y > heading.y);
    await page.evaluate(() => {
      const grid = document.querySelector('.camera-grid');
      grid.classList.add('is-focused');
      for (const card of grid.querySelectorAll('.camera-card')) card.hidden = card.dataset.id !== 'a';
    });
    assert.equal(await tile('b').isVisible(), false);
    assert.ok((await rect('a')).height < 900);
    await page.evaluate(() => {
      const grid = document.querySelector('.camera-grid');
      grid.classList.remove('is-focused');
      for (const card of grid.querySelectorAll('.camera-card')) card.hidden = false;
    });
    assert.equal(
      await tile('a')
        .locator('video')
        .evaluate((video, original) => video === original, originalVideo),
      true,
    );
    // The trailing-column tile must grow within its row, even when no video
    // is playing. Repeating with live presentation must yield identical geometry.
    const states = await page.evaluate(() => {
      const grid = document.querySelector('.camera-grid');
      grid.querySelectorAll('.camera-room-heading').forEach(heading => heading.remove());
      const cards = [...grid.querySelectorAll('.camera-card')];
      cards.forEach(card => {
        card.dataset.size = 'regular';
        card.dataset.state = 'idle';
      });
      window.layout.update();
      const target = cards[2];
      const read = () => {
        const r = target.getBoundingClientRect();
        return [r.x, r.y, r.width, r.height];
      };
      const before = read();
      target.dataset.size = 'large';
      window.layout.update();
      const idle = read();
      target.dataset.size = 'regular';
      target.dataset.state = 'live';
      window.layout.update();
      const liveBefore = read();
      target.dataset.size = 'large';
      window.layout.update();
      const live = read();
      return { before, idle, liveBefore, live };
    });
    near(states.before[1], states.idle[1]);
    assert.deepEqual(states.before, states.liveBefore);
    assert.deepEqual(states.idle, states.live);
    // Commit both mixed-size directions, with a stable grid until release.
    await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.camera-card')];
      cards.forEach(card => {
        card.dataset.size = card.dataset.id === 'a' ? 'large' : 'regular';
      });
      window.layout.update();
    });
    for (const [fromId, toId] of [
      ['c', 'a'],
      ['a', 'c'],
    ]) {
      const ids = await page.locator('.camera-card').evaluateAll(cards => cards.map(card => card.dataset.id));
      const count = await page.evaluate(() => window.commitCount);
      const target = await rect(toId);
      await startDrag(fromId);
      await page.mouse.move(target.x + target.width * 0.4, target.y + target.height * 0.4);
      await page.waitForFunction(id => document.querySelector('.reorder-target')?.dataset.id === id, toId);
      await checkIndicator(toId, fromId === 'a');
      assert.deepEqual(
        await page.locator('.camera-card').evaluateAll(cards => cards.map(card => card.dataset.id)),
        ids,
      );
      await page.mouse.up();
      const expected = ids.filter(id => id !== fromId);
      expected.splice(ids.indexOf(toId), 0, fromId);
      assert.deepEqual(
        await page.locator('.camera-card').evaluateAll(cards => cards.map(card => card.dataset.id)),
        expected,
      );
      assert.equal(await page.evaluate(() => window.commitCount), count + 1);
      assert.equal(await indicator.count(), 0);
    }
    assert.deepEqual(errors, []);
  },
);

test(
  'camera recovery waits for a delayed control commit without accepting missing or clipped controls',
  { timeout: 15000 },
  async t => {
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(1500);
    const render = (width = 32, extra = '') =>
      page.setContent(`
    <style>.camera-card{position:relative;width:300px;height:140px}button{width:${width}px;height:32px}${extra}</style>
    <article class="camera-card" data-state="live"><button data-action="sound" hidden>sound</button>
    <button data-action="more" aria-expanded="false" onclick="this.nextElementSibling.hidden = this.getAttribute('aria-expanded') === 'true'; this.setAttribute('aria-expanded', String(!this.nextElementSibling.hidden))">more</button>
    <span hidden><button data-action="size">size</button></span><button data-action="fullscreen">full</button></article>`);
    const tile = page.locator('.camera-card');
    const sound = tile.locator('[data-action="sound"]');
    await render();
    assert.equal(await sound.isVisible(), false);
    await page.evaluate(() =>
      setTimeout(() => {
        document.querySelector('[data-action="sound"]').hidden = false;
      }, 100),
    );
    await assertRecoveredPlaybackControls(tile);
    await render();
    await assert.rejects(assertRecoveredPlaybackControls(tile), /sound control did not become visible/);
    await render(20);
    await sound.evaluate(el => {
      el.hidden = false;
    });
    await assert.rejects(assertRecoveredPlaybackControls(tile), /sound has a usable width/);
    await render(32, 'button[data-action="fullscreen"]{position:absolute;left:295px}');
    await sound.evaluate(el => {
      el.hidden = false;
    });
    await assert.rejects(assertRecoveredPlaybackControls(tile), /fullscreen stays within the camera tile/);
  },
);

/** In place of the reader of the cards: it answers at once, and keeps what the page asked of each camera. */
const recordingReader = `
window.readers = [];
export function archiveController(view, { onReady, onChooseSpeed, onTogglePlayback }) {
  let rates = { continuous: 1, clip: 1 };
  const show = patch => view.updatePart('player', patch);
  const reader = {
    asked: [], instant: undefined, playing: true, presentation: { open() {}, close() {} },
    get rates() { return rates; },
    set rates(value) { rates = value; show({ speed: value.continuous }); },
    set sharedClock(value) {},
    set sharedPlaying(value) {},
    setCamera() {}, stop() {}, catchUp() {}, setPlaying() {},
    destroy() { window.readers.splice(window.readers.indexOf(reader), 1); },
    hold(held) { reader.asked.push(held ? 'hold' : 'play'); },
    async load() {},
    async seek(at) { reader.instant = at; show({ controls: true, playing: true }); queueMicrotask(onReady); },
    follow(rate) {
      if (rate === rates.continuous) return false;
      reader.rates = { ...rates, continuous: rate };
      reader.asked.push('read at ' + rate);
      queueMicrotask(onReady);
      return true;
    },
  };
  window.readers.push(reader);
  const chooseSpeed = rate => { if (reader.follow(rate)) onChooseSpeed(); };
  view.update({ actions: { player: { chooseSpeed, togglePlayback: onTogglePlayback } } });
  return reader;
}`;

/** Several cameras follow one speed, and a camera that was given its own keeps it. */
async function assertSharedSpeed(page) {
  const chosen = page.locator('#review-camera input[type="checkbox"]');
  for (const index of [4, 5, 6]) await chosen.nth(index).check();
  await page.getByRole('button', { name: 'הצג בשעה שנבחרה' }).click();
  const tiles = page.locator('.review-video');
  const buttons = tiles.getByRole('group', { name: 'פקדי ניגון' });
  await buttons.nth(2).waitFor();
  for (const group of await buttons.all()) {
    assert.equal(await group.getByRole('button', { name: 'השהה' }).isVisible(), true);
    assert.equal(await group.getByRole('button', { name: 'מהירות צפייה 1×' }).isVisible(), true);
    assert.equal(await group.evaluate(element => element.parentElement.className), 'archive-screen');
  }
  const choose = async (place, rate) => {
    await place.getByRole('button', { name: /^מהירות/ }).click();
    await page
      .getByRole('group', { name: 'מהירויות צפייה' })
      .getByRole('button', { name: rate + '×', exact: true })
      .click();
  };
  const speeds = () => page.evaluate(() => window.readers.map(reader => reader.rates.continuous));
  const toolbar = page.locator('#review-toolbar');
  await page.evaluate(() => window.readers.forEach(reader => reader.asked.splice(0)));
  await choose(toolbar, 4);
  assert.deepEqual(await speeds(), [4, 4, 4]);
  // Nobody goes on before every camera shows a picture at the new speed.
  const asked = await page.evaluate(() => window.readers.map(reader => reader.asked));
  assert.deepEqual(asked, Array(3).fill(['hold', 'read at 4', 'play']));
  await choose(buttons.nth(1), 1);
  await choose(toolbar, 16);
  assert.deepEqual(await speeds(), [16, 1, 16]);
  // At the speed of the others it follows them again.
  await choose(buttons.nth(1), 16);
  await choose(toolbar, 0.5);
  assert.deepEqual(await speeds(), [0.5, 0.5, 0.5]);
  await toolbar.getByRole('button', { name: 'מהירות כל המצלמות 0.5×' }).waitFor();
}

test(
  'the Camera React shell preserves the live workspace, recording navigation and theme',
  { timeout: 90000 },
  async t => {
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
    const workspace = await testWorkspace(t, 'camera-ui');
    await run(process.execPath, ['scripts/build-device-web.mts', 'camera', workspace]);
    const mount = '/apps/camera';
    let source = 'configured';
    const cameras = [
      { id: deviceId, name: 'כניסה', alias: 'שער צפוני', room: 'חוץ' },
      ...Array.from({ length: 10 }, (_, i) => ({
        id: (i + 1).toString(16).padStart(24, '0'),
        name: 'מצלמה ' + (i + 2),
      })),
    ].map((camera, index) => ({
      ...camera,
      go2rtcAvailable: true,
      features: {
        id: camera.id,
        recordings: true,
        direct: true,
        move: index !== 2,
        locate: true,
        power: index === 0,
        settings: index === 0,
        group: [1, 2].includes(index) ? 'fixture-dual' : 'fixture-' + camera.id,
      },
    }));
    const types = {
      html: 'text/html',
      js: 'text/javascript',
      css: 'text/css',
      svg: 'image/svg+xml',
      woff2: 'font/woff2',
    };
    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const rawPath = url.pathname;
      if (rawPath === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h1>HomeHub</h1>');
      const path = rawPath.slice(mount.length);
      if (path === '/api/cameras' && source === 'catalog-down') return res.writeHead(503).end();
      if (path === '/api/cameras' || path === '/api/device-capabilities') {
        const channels =
          source === 'configured'
            ? cameras
            : cameras.slice(1, 3).map((camera, index) => {
                const configured = source !== 'account' && index === 0;
                return {
                  ...camera,
                  go2rtcAvailable: configured && source !== 'service-down',
                  go2rtcConfigured: configured,
                  features: { ...camera.features, sharedLive: true },
                };
              });
        const value =
          path === '/api/cameras'
            ? source === 'catalog-partial'
              ? {
                  cameras: [],
                  inventoryAvailable: false,
                  go2rtcAvailable: true,
                  sources: { go2rtc: 'empty', xiaomi: 'unavailable' },
                }
              : {
                  cameras: channels.map(camera => ({ ...camera, membership: ['xiaomi'] })),
                  inventoryAvailable: true,
                  go2rtcAvailable: source === 'configured' || source === 'partial',
                }
            : { devices: cameras.map(({ features }) => features) };
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
      }
      if (path === '/assets/runtime.js')
        return res
          .writeHead(200, { 'Content-Type': types.js })
          .end('export const mount = ' + JSON.stringify(mount) + ';');
      const name =
        path === '/cameras/'
          ? 'cameras.html'
          : path === '/cameras/recordings/'
            ? 'recordings.html'
            : path.split('/').at(-1);
      if (!name || !/^[-\w]+\.(?:html|js|css|svg|woff2)$/.test(name)) return res.writeHead(404).end();
      const dir = ['cameras.html', 'recordings.html', 'camera-shell.js', 'camera-shell.css'].includes(name)
        ? workspace
        : [
              'base.css',
              'camera-archive.css',
              'icons.svg',
              'favicon.svg',
              'presentation.css',
              'presentation.js',
              'heebo-hebrew.woff2',
              'heebo-latin.woff2',
              'pointer-reorder.js',
              'floating-notice.css',
              'home-shortcuts.js',
              'bounded-json.js',
              'talk-capture.js',
              'talk-microphone.js',
            ].includes(name)
          ? 'shared/ui'
          : 'apps/camera/public';
      void readFile(join(dir, name), name.endsWith('.woff2') ? undefined : 'utf8').then(
        content => {
          const extension = name.split('.').at(-1);
          const body = extension === 'html' ? withoutManifest(content) : content;
          const role =
            extension === 'html' && url.searchParams.get('fixture-role') === 'control'
              ? '<meta name="homehub-gateway-role" content="control">'
              : '';
          res
            .writeHead(200, { 'Content-Type': types[extension] })
            .end(role ? body.replace('</head>', role + '</head>') : body);
        },
        () => res.writeHead(404).end(),
      );
    });
    const port = await listen(server);
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
    t.after(() => browser.close());
    const cameraPage = 'http://127.0.0.1:' + port + mount + '/cameras/';
    const powerPage = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    try {
      const powerWrites = [];
      let on = true;
      await powerPage.route(`**${mount}/api/devices/${deviceId}/power`, async route => {
        const request = route.request();
        if (request.method() === 'POST') {
          assert.equal(request.headers()['x-camera-action'], 'power');
          const body = request.postDataJSON();
          assert.deepEqual(body, { expected: on, on: !on });
          powerWrites.push(body.on);
          on = body.on;
        }
        await route.fulfill({ json: { on } });
      });
      await powerPage.route(`**${mount}/api/devices/${deviceId}/settings`, route =>
        route.fulfill({ json: { values: {}, writable: [] } }),
      );
      await powerPage.goto(cameraPage + '?fixture-role=control');
      const tile = powerPage.locator(`.camera-card[data-id="${deviceId}"]`);
      const settingsDialog = powerPage.getByRole('dialog', { name: 'הגדרות מצלמה' });
      const power = settingsDialog.getByRole('switch', { name: 'מצלמה פעילה', exact: true });
      const confirm = powerPage.getByRole('dialog', { name: 'שינוי מצב המצלמה' });
      await clickCameraControl(tile, 'settings');
      await power.click();
      await confirm.getByRole('button', { name: 'ביטול', exact: true }).click();
      assert.deepEqual(powerWrites, []);
      await power.click();
      await confirm.getByRole('button', { name: 'אישור', exact: true }).click();
      await settingsDialog
        .getByRole('switch', { name: 'מצלמה פעילה', checked: false })
        .and(powerPage.locator(':enabled'))
        .waitFor();
      assert.equal(await tile.locator('[data-action=play]').isDisabled(), true);
      await power.click();
      await confirm.getByRole('button', { name: 'אישור', exact: true }).click();
      await settingsDialog
        .getByRole('switch', { name: 'מצלמה פעילה', checked: true })
        .and(powerPage.locator(':enabled'))
        .waitFor();
      await settingsDialog.getByRole('button', { name: 'סגירה', exact: true }).click();
      await tile.locator('[data-action=play]:enabled').waitFor();
      assert.deepEqual(powerWrites, [false, true]);
    } finally {
      await powerPage.close();
    }
    const touchContext = await browser.newContext({
      hasTouch: true,
      isMobile: true,
      viewport: { width: 390, height: 840 },
    });
    const touchPage = await touchContext.newPage();
    const touch = await touchContext.newCDPSession(touchPage);
    const shortcutAsset = touchPage.waitForResponse(
      response => new URL(response.url()).pathname === mount + '/assets/home-shortcuts.js',
    );
    await touchPage.goto('http://127.0.0.1:' + port + mount + '/cameras/');
    assert.equal((await shortcutAsset).status(), 200, 'the Camera module graph must load the shared shortcuts asset');
    assert.equal(
      await touchPage.locator('[autofocus]').count(),
      0,
      'the camera shell must not autofocus during iframe navigation',
    );
    // Hidden nested disclosures still participate in strict locator matching.
    assert.equal(await touchPage.locator('.view-settings > summary').count(), 1);
    assert.equal(await touchPage.locator('#home-shortcut-settings > summary').count(), 1);
    assert.equal(await touchPage.locator('#home-shortcut-settings').evaluate(panel => panel.hidden), true);
    const touchCards = touchPage.locator('.camera-card');
    const firstTouchTile = touchCards.first();
    await firstTouchTile.waitFor();
    const touchId = await firstTouchTile.getAttribute('data-id');
    assert.equal(await touchCards.locator('[data-action=settings]:visible').count(), 0);
    assert.equal(await firstTouchTile.locator('[data-action=edit]').isDisabled(), true);
    const firstBounds = await firstTouchTile.boundingBox();
    const secondBounds = await touchCards.nth(1).boundingBox();
    const touchAt = async (type, box) =>
      touch.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: box ? [{ x: box.x + box.width * 0.35, y: box.y + box.height * 0.35 }] : [],
      });
    await touchAt('touchStart', firstBounds);
    await touchPage.locator('.camera-drag-preview').waitFor({ timeout: 3000 });
    await touchAt('touchMove', secondBounds);
    await touchPage.locator('.camera-card.reorder-target').waitFor();
    assert.equal(await firstTouchTile.getAttribute('data-id'), touchId);
    await touchAt('touchEnd');
    await touchPage.locator('.camera-drag-preview').waitFor({ state: 'detached' });
    await touchPage.reload();
    assert.equal(await touchCards.nth(1).getAttribute('data-id'), touchId);
    await firstTouchTile.evaluate(card => {
      card.requestFullscreen = () => Promise.reject(new Error('Fullscreen blocked'));
    });
    await firstTouchTile.locator('.tile-screen').tap({ position: { x: 90, y: 80 } });
    await firstTouchTile.locator('[data-action=fullscreen]').tap();
    const touchFullscreen = touchPage.locator('.camera-card.viewer-fullscreen-fallback');
    await touchFullscreen.waitFor();
    const touchScreen = touchFullscreen.locator('.tile-screen');
    assert.equal(
      await touchScreen.evaluate(screen => {
        const rect = screen.getBoundingClientRect();
        return rect.x === 0 && rect.y === 0 && rect.width === innerWidth && rect.height === innerHeight;
      }),
      true,
    );
    const touchOverlay = touchFullscreen.locator('.archive-overlay');
    assert.equal(await touchOverlay.isVisible(), false);
    await touchFullscreen.locator('.archive-timeline-trigger').tap();
    await touchOverlay.waitFor();
    assert.equal(
      await touchOverlay.evaluate(panel => {
        const { left, right, bottom } = panel.getBoundingClientRect();
        return left === 0 && right === innerWidth && bottom === innerHeight;
      }),
      true,
    );
    await touchScreen.tap({ position: { x: 90, y: 80 } });
    await touchOverlay.waitFor({ state: 'hidden' });
    await touchFullscreen.locator('[data-action=fullscreen]').tap();
    await touchFullscreen.waitFor({ state: 'detached' });
    await touchContext.close();
    const page = await browser.newPage({ viewport: { width: 390, height: 840 } });
    page.setDefaultTimeout(8000);
    await page.addInitScript(
      ({ id, first }) => {
        const key = 'camera-hub.layout.v1';
        if (localStorage.getItem(key)) return;
        localStorage.setItem(
          key,
          JSON.stringify({
            columns: '2',
            order: [first, id],
            large: [],
            engine: 'go2rtc',
            volume: 45,
            layouts: [{ name: 'תצוגה קודמת', columns: '3', order: [id, first], large: [id] }],
          }),
        );
      },
      { id: deviceId, first: cameras[1].id },
    );
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(cameraPage + '?fixture-role=control');
    const assetUrl = async selector =>
      page.locator(selector).evaluate(node => new URL(node.getAttribute('href'), document.baseURI).pathname);
    assert.equal(await assetUrl('link[rel=icon]'), mount + '/favicon.svg');
    // Light is the default of every application.
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    await page.getByRole('button', { name: 'מעבר למצב כהה' }).waitFor();
    const cards = page.locator('#camera-grid > [data-id]');
    await cards.nth(10).waitFor();
    assert.equal(await cards.locator('[data-action=archive]').count(), 0);
    assert.equal(await cards.locator('.archive-timeline-trigger:visible').count(), 11);
    const gridGap = await page
      .locator('#camera-grid')
      .evaluate(
        grid => grid.getBoundingClientRect().top - document.querySelector('.sitebar').getBoundingClientRect().bottom,
      );
    assert.ok(gridGap >= 20 && gridGap <= 28, 'the grid starts just below the toolbar');
    assert.equal(await cards.first().getAttribute('data-id'), cameras[1].id);
    assert.equal(await page.locator('#camera-grid').getAttribute('data-columns'), '2');
    const editNorthGate = cards.getByRole('button', { name: 'עריכת שם וחדר – שער צפוני' });
    await editNorthGate.click();
    await page.locator('#camera-edit[open]').waitFor();
    await page.locator('#cancel-camera-edit').click();
    assert.equal(await page.locator('.tile-header, .reorder-grip').count(), 0);
    const engineAttempts = [];
    const directAttempts = [];
    await page.routeWebSocket(
      url => new URL(url).pathname === mount + '/stream',
      socket => {
        const url = new URL(socket.url());
        if (url.searchParams.get('engine') === 'xiaomi') {
          directAttempts.push(url);
          socket.send(JSON.stringify({ type: 'error', value: 'profileSignIn' }));
        } else {
          engineAttempts.push(url.searchParams.get('id'));
          socket.onMessage(() =>
            socket.send(JSON.stringify({ type: 'error', value: 'mse: streams: 401 Unauthorized' })),
          );
        }
      },
    );
    const directRequests = [];
    await page.route(
      url => url.pathname === `${mount}/api/devices/${deviceId}/control`,
      route => route.fulfill({ json: { ticket: 'b'.repeat(48) } }),
    );
    page.on('request', request => {
      if (new URL(request.url()).pathname === `${mount}/api/devices/${deviceId}/session`) directRequests.push(request);
    });
    const motorTile = cards.filter({ hasText: 'שער צפוני' });
    await motorTile.locator('[data-action=play]').click();
    await motorTile.getByText('לא התקבל אישור מחשבון Xiaomi', { exact: false }).waitFor();
    assert.deepEqual(engineAttempts, []);
    assert.equal(directAttempts.length, 1);
    assert.ok(directAttempts.every(url => url.searchParams.get('id') === deviceId && url.searchParams.get('view')));
    assert.equal(directRequests.length, 0);
    assert.equal(await page.locator('#live-engine').inputValue(), 'xiaomi');
    await page.locator('.view-settings > summary').click();
    assert.equal(await page.locator('#xiaomi-account-open').isVisible(), true);
    await page.locator('#live-engine').selectOption('go2rtc');
    await page.locator('.view-settings > summary').click();
    await motorTile.scrollIntoViewIfNeeded();
    await motorTile.getByText('go2rtc דורש אימות', { exact: false }).waitFor();
    assert.deepEqual(engineAttempts, [deviceId]);
    assert.equal(directAttempts.length, 1);
    await page.locator('#stop-all').click();
    await page.locator('#stop-all:disabled').waitFor();
    await page.locator('.view-settings > summary').click();
    assert.equal(await page.locator('#stream-policy').inputValue(), 'keep');
    assert.equal(await page.locator('.view-options').evaluate(menu => menu.scrollWidth <= menu.clientWidth), true);
    await page.locator('#saved-layouts').selectOption('תצוגה קודמת');
    assert.equal(await page.locator('#camera-grid').getAttribute('data-columns'), '3');
    assert.equal(await page.locator('#live-volume').inputValue(), '45');
    assert.equal(await cards.first().getAttribute('data-id'), deviceId);
    assert.equal(await cards.first().getAttribute('data-size'), 'large');
    await page.locator('.view-settings > summary').click();
    await cards.first().locator('[data-action=size]').waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 1280, height: 850 });
    await page.waitForFunction(
      () => document.querySelector('.camera-card').style.getPropertyValue('--camera-span') === '2',
    );
    await clickCameraControl(cards.first(), 'size');
    assert.equal(await cards.first().getAttribute('data-size'), 'regular');
    assert.equal(await cards.first().evaluate(card => card.style.getPropertyValue('--camera-span')), '1');
    await page.setViewportSize({ width: 390, height: 840 });
    await clickCameraControl(cards.first(), 'focus');
    await page.locator('#focus-bar').waitFor();
    assert.equal(await cards.nth(1).isVisible(), false);
    await page.locator('#leave-focus').click();
    await cards.nth(1).waitFor();
    assert.equal(await page.locator('#stop-all').isDisabled(), true);
    await exerciseCameraPlayback(
      page,
      mount,
      deviceId,
      cameras[1].id,
      cameras.map(camera => camera.id),
      new Set([cameras[1].id, cameras[2].id]),
    );
    // The page plays several cameras; what each of them reads from its card is not part of this test.
    await page.route('**/assets/archive-controller.js', route =>
      route.fulfill({ contentType: 'text/javascript', body: recordingReader }),
    );
    const reviewScript = Promise.withResolvers();
    await page.route('**/assets/recordings.js', async route => {
      await reviewScript.promise;
      await route.continue();
    });
    await page.getByRole('link', { name: 'הקלטות', exact: true }).click();
    await page.getByRole('heading', { name: 'הקלטות מצלמות' }).waitFor();
    assert.equal(await assetUrl('.sitebar a[href="../"]'), mount + '/cameras/');
    const reviewEntry = await page.locator('script[type=module]').evaluate(node => new URL(node.src).pathname);
    assert.equal(reviewEntry, mount + '/assets/recordings.js');
    // A list that was opened before the script arrived stays open.
    await page.locator('.review-camera-picker summary').click();
    reviewScript.resolve();
    await page.locator('#review-camera input').first().waitFor();
    assert.equal(await page.locator('#review-camera input[type="checkbox"]').count(), 11);
    assert.equal(await page.locator('#review-camera input:checked').count(), 0);
    await page.getByRole('button', { name: 'מעבר למצב כהה' }).waitFor();
    assert.equal(await page.locator('html').getAttribute('dir'), 'rtl');
    await assertSharedSpeed(page);
    await page.getByRole('link', { name: 'מצלמות', exact: true }).click();
    await page.locator('#start-all:enabled').waitFor();
    await page.locator('#start-all').click();
    await page.waitForFunction(() => window.fixtureSessions?.filter(s => s.direct && !s.closed).length > 5);
    await page.getByRole('link', { name: 'דף הבית' }).click();
    await page.getByRole('heading', { name: 'HomeHub' }).waitFor();
    source = 'account';
    await page.goto('http://127.0.0.1:' + port + mount + '/cameras/');
    await cards.nth(1).waitFor();
    await page.locator('#start-all').click();
    const lensState = async (card, state, engine = 'xiaomi') =>
      page.waitForFunction(
        ({ id, state, engine }) => {
          const tile = document.querySelector(`.camera-card[data-id="${id}"]`);
          return tile?.dataset.engine === engine && tile.dataset.state === state;
        },
        { id: await card.getAttribute('data-id'), state, engine },
      );
    const openSockets = () =>
      page.evaluate(() =>
        window.fixtureSessions
          .filter(session => !session.closed)
          .map(({ direct, path }) => ({ direct, dual: new URL(path, location.href).searchParams.get('dual') === '1' })),
      );
    await Promise.all([lensState(cards.first(), 'live'), lensState(cards.nth(1), 'live')]);
    assert.deepEqual(await openSockets(), [
      { direct: true, dual: true },
      { direct: true, dual: true },
    ]);
    await page.locator('.view-settings > summary').click();
    await page.locator('#live-dual-view').uncheck();
    await page.locator('#resume-selection').check();
    await page.locator('.view-settings > summary').click();
    await lensState(cards.first(), 'live');
    await cards.nth(1).getByText('בחרו בעדשה זו כדי לעבור אליה').waitFor();
    await cards.nth(1).locator('[data-action=play]').click();
    await lensState(cards.nth(1), 'live');
    assert.equal(await cards.first().locator('video').count(), 0);
    await cards.nth(1).locator('[data-action=play]').click();
    await page.waitForFunction(() => window.fixtureSessions.every(session => session.closed));
    assert.equal(await cards.first().locator('video').count(), 0);
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('camera-hub.layout.v1')).selected), []);
    await page.locator('#start-all').click();
    await lensState(cards.nth(1), 'live');
    await page.reload();
    await cards.nth(1).waitFor();
    await page.locator('.view-settings > summary').click();
    assert.equal(await page.locator('#live-dual-view').isChecked(), false);
    await page.locator('#live-dual-view').check();
    await page.locator('.view-settings > summary').click();
    await page.locator('#start-all').click();
    await Promise.all([lensState(cards.first(), 'live'), lensState(cards.nth(1), 'live')]);
    assert.deepEqual(await openSockets(), [
      { direct: true, dual: true },
      { direct: true, dual: true },
    ]);
    await page.locator('#stop-all').click();
    await page.waitForFunction(() => window.fixtureSessions.every(session => session.closed));

    source = 'partial';
    await page.locator('#refresh').click();
    await page.locator('.view-settings > summary').click();
    await page.locator('#live-engine').selectOption('go2rtc');
    await page.locator('.view-settings > summary').click();
    await page.locator('#start-all').click();
    await lensState(cards.first(), 'live', 'go2rtc');
    await lensState(cards.nth(1), 'idle', 'go2rtc');
    assert.deepEqual(await openSockets(), [{ direct: false, dual: false }]);
    assert.equal(await cards.nth(1).locator('[data-action=play]').isDisabled(), true);
    await cards.nth(1).getByRole('button', { name: 'עבור ל־Xiaomi' }).click();
    await Promise.all([lensState(cards.first(), 'live'), lensState(cards.nth(1), 'live')]);
    assert.deepEqual(await openSockets(), [
      { direct: true, dual: true },
      { direct: true, dual: true },
    ]);
    await cards.nth(1).getByRole('button', { name: 'חזור ל־go2rtc' }).click();
    await lensState(cards.first(), 'live', 'go2rtc');
    assert.deepEqual(await openSockets(), [{ direct: false, dual: false }]);
    source = 'service-down';
    await page.locator('#refresh').click();
    await cards.nth(1).getByRole('button', { name: 'עבור ל־Xiaomi' }).waitFor();
    assert.equal(await cards.first().getAttribute('data-engine'), 'go2rtc');
    const streaming = cards.first();
    const video = await streaming.locator('video').elementHandle();
    const opened = await page.evaluate(() => window.fixtureSessions.length);
    assert.equal(await video.evaluate(node => node.muted), false);
    const gridTop = await page.locator('#camera-grid').evaluate(grid => grid.offsetTop);
    source = 'catalog-down';
    await page.locator('#refresh').click();
    const catalogWarning = page
      .locator('#catalog-status .operation-toast')
      .filter({ hasText: 'רשימת המצלמות לא התעדכנה.' });
    await catalogWarning.waitFor();
    assert.equal(await page.locator('#camera-grid').evaluate(grid => grid.offsetTop), gridTop);
    assert.equal(await streaming.getAttribute('data-catalog-pending'), '');
    assert.equal(await video.evaluate(node => node.isConnected), true);
    await clickCameraControl(streaming, 'sound');
    assert.equal(await video.evaluate(node => node.muted), true);
    await clickCameraControl(streaming, 'fullscreen');
    await page.locator('.camera-card.viewer-fullscreen').waitFor();
    await clickCameraControl(streaming, 'fullscreen');
    await clickCameraControl(streaming, 'play');
    await page.waitForFunction(() => window.fixtureSessions.every(session => session.closed));
    const queued = cards.nth(1);
    assert.equal(await queued.locator('video').count(), 0);
    assert.equal(await page.locator('#stop-all').isEnabled(), true);
    await queued.locator('[data-action=play]').click();
    assert.equal(await page.locator('#stop-all').isDisabled(), true);
    source = 'partial';
    await page.locator('#refresh').click();
    await page.locator('#refresh:enabled').waitFor();
    await catalogWarning.getByRole('button', { name: 'אישור הודעה' }).click();
    await catalogWarning.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => window.fixtureSessions.length), opened);
    assert.equal(await streaming.locator('video').count(), 0);
    assert.equal(await page.locator('#stop-all').isDisabled(), true);
    await page.locator('#start-all').click();
    await lensState(streaming, 'live', 'go2rtc');
    source = 'catalog-partial';
    await page.locator('#refresh').click();
    await streaming.locator('video').waitFor();
    await page.locator('#camera-grid [data-catalog-pending]').first().waitFor();
    assert.equal(await cards.count(), 2);
    await page.locator('#stop-all').click();
    await page.waitForFunction(() => window.fixtureSessions.every(session => session.closed));
    assert.deepEqual(errors, []);
  },
);
