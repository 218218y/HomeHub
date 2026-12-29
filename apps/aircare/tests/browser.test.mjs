import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { access as fileAccess, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { testWorkspace } from '../../../tests/workspace.mjs';
import { testCertificate } from '../../../tests/tls-fixture.mjs';
import { gatewayAccess } from '../../../platform/gateway-access.mts';
import { listenGateway } from '../../../platform/gateway.mts';

const application = fileURLToPath(new URL('..', import.meta.url));

test(
  'AirCare imports devices and recovers its browser session after a service restart',
  { timeout: 155000 },
  async t => {
    let stop;
    const folder = await testWorkspace(t, 'aircare-browser', () => stop?.());
    const { chromium } = await import(pathToFileURL(resolve(process.env.PLAYWRIGHT_PATH)).href);
    const reserve = createServer();
    reserve.listen(0, '127.0.0.1');
    await once(reserve, 'listening');
    const port = reserve.address().port;
    await new Promise(done => reserve.close(done));
    const bootstrap = `
import sys
import json
import threading
import time
import unittest
import httpx
from pathlib import Path
from devices import Devices
from browser_faults import BrowserFaults
from run import create_app
from test_aircare import Transport
from test_xiaomi import EmailFixture, FakeCloud
from xiaomi_cloud import XiaomiCloud
from xiaomi_import import XiaomiImport
import uvicorn
port = int(sys.argv[1])
root = Path(sys.argv[2])
transport = Transport()
# Run the real password/CAPTCHA/email protocol against the same synthetic
# Xiaomi server used by the Python regression tests. QR remains pending until
# the test signals approval, so stopping the service during QR is deterministic.
class BrowserCloud(XiaomiCloud):
    def __init__(self):
        super().__init__(httpx.MockTransport(EmailFixture(unittest.TestCase())))
        self.fixture = FakeCloud()

    async def begin(self):
        self.fixture.allow.clear()
        return await self.fixture.begin()

    async def confirm(self, login):
        approval = root / 'approve-qr'
        if approval.exists():
            approval.unlink()
            self.fixture.allow.set()
        return await self.fixture.confirm(login)

    async def inventory(self, account, region):
        return await self.fixture.inventory(account, region)

def external_changes():
    signal = root / 'external-pm25'
    while True:
        if signal.exists():
            transport.states['192.168.1.20']['pm25'] = int(signal.read_text())
            signal.unlink()
        state_signal = root / 'external-state'
        if state_signal.exists():
            changes = json.loads(state_signal.read_text())
            for key, value in changes.items():
                if value is None:
                    transport.states['192.168.1.20'].pop(key, None)
                else:
                    transport.states['192.168.1.20'][key] = value
            state_signal.unlink()
        time.sleep(.1)
threading.Thread(target=external_changes, daemon=True).start()
app = create_app(port, root / 'aircare.sqlite3', root / 'credentials',
                 device_factory=lambda path, vault: Devices(path, vault, connection=transport.connect, locator=transport.locate),
                 import_factory=lambda ctl: XiaomiImport(ctl, cloud=BrowserCloud(),
                     probe=lambda ip: transport.states.get(ip, {}).get('id'), cooldown=0))
uvicorn.run(BrowserFaults(app, root), host='127.0.0.1', port=port, access_log=False)
`;
    const base = 'http://127.0.0.1:' + port;
    async function start() {
      const python =
        process.env.HOMEHUB_BUILD_PYTHON ||
        JSON.parse(
          execFileSync(
            'python.exe',
            ['-E', '-s', join(application, '../../scripts/Prepare-PythonBuild.py'), 'aircare'],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
          ),
        ).python;
      const child = spawn(python, ['-c', bootstrap, String(port), folder], {
        cwd: application,
        env: { ...process.env, PYTHONPATH: join(application, 'tests') },
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let errors = '';
      child.stderr.on('data', chunk => {
        errors += chunk;
      });
      const closed = once(child, 'close');
      stop = async () => {
        child.kill();
        await closed;
      };
      for (let attempts = 0; ; attempts++) {
        if (
          await fetch(base + '/health').then(
            response => response.ok,
            () => false,
          )
        )
          break;
        assert.ok(attempts < 50 && child.exitCode === null, errors);
        await delay(200);
      }
    }
    await start();
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
    page.setDefaultTimeout(8000);
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    async function checkShellAssets(page, prefix) {
      const assets = await page
        .locator('head :is(link[href], script[src])')
        .evaluateAll(nodes => nodes.map(node => node.getAttribute('href') ?? node.getAttribute('src')));
      assert.ok(assets.includes('./assets/presentation.js') && assets.includes('./assets/presentation.css'));
      for (const asset of assets) {
        assert.ok(asset.startsWith('./assets/'), asset);
        const url = new URL(asset, page.url());
        assert.equal(url.pathname, prefix + asset.slice(1));
        const reply = await page.request.get(url.href);
        assert.equal(reply.status(), 200, url.pathname);
        const mime = reply.headers()['content-type'].split(';', 1)[0];
        const extension = url.pathname.split('.').at(-1);
        const expected = {
          css: ['text/css'],
          js: ['text/javascript', 'application/javascript'],
          svg: ['image/svg+xml'],
          woff2: ['font/woff2'],
        };
        assert.ok(expected[extension]?.includes(mime), `${url.pathname} responded with ${mime}`);
      }
    }
    await page.goto(base, { waitUntil: 'networkidle' });
    assert.equal(await page.locator('html').getAttribute('dir'), 'rtl');
    await checkShellAssets(page, '');
    await page.getByText('אין מטהרים ברשימה', { exact: true }).waitFor();
    const header = page.locator('.app-header');
    const homeLink = header.getByRole('link', { name: 'דף הבית' });
    const tabs = header.getByRole('navigation', { name: 'מסכי מטהר האוויר' });
    const open = name => tabs.getByRole('button', { name, exact: true }).click();
    const connected = page.locator('.connection[data-online="true"]');
    // AirCare opens light like every application; the header offers the dark mode.
    const themeButton = header.getByRole('button', { name: 'מצב כהה' });
    await header.getByRole('heading', { name: 'מטהר אוויר', exact: true }).waitFor();
    assert.equal(await homeLink.getAttribute('href'), '/home');
    assert.equal(await homeLink.locator('svg').count(), 1);
    assert.equal(await themeButton.locator('svg').count(), 1);
    const homeBox = await homeLink.boundingBox(),
      tabsBox = await tabs.boundingBox(),
      themeBox = await themeButton.boundingBox();
    assert.ok(homeBox.x > themeBox.x && tabsBox.y >= homeBox.y);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await page.getByRole('group', { name: 'בחירת מטהר' }).count(), 0);
    async function add(ip, name) {
      await open('הגדרות');
      await page.getByRole('button', { name: 'הוספת מטהר' }).click();
      await page.getByRole('button', { name: 'אפשרויות מתקדמות · הוספה ידנית' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('שם המטהר').fill(name);
      await dialog.getByLabel('חדר').fill('סלון');
      await dialog.getByLabel('כתובת IPv4').fill(ip);
      await dialog.getByLabel('אסימון miIO').fill('00112233445566778899aabbccddeeff');
      await dialog.getByRole('button', { name: 'אימות ושמירה' }).click();
      await page.getByRole('heading', { name, exact: true }).waitFor();
    }
    await add('192.168.1.20', 'מטהר ראשון');
    assert.equal(await page.getByRole('group', { name: 'בחירת מטהר' }).count(), 0);
    assert.equal(await page.getByText('1 מטהרים', { exact: true }).count(), 0);
    assert.equal(await page.locator('.gauge strong').innerText(), '8');
    const scheduleScope = JSON.stringify(['https://project.supabase.co', 'test-home']);
    await writeFile(
      join(folder, 'aircare-schedule-cloud.json'),
      JSON.stringify({ scope: scheduleScope, items: {}, processed: {}, readAt: Date.now(), scheduleProtocol: 2 }),
    );
    const schedulePanel = page.locator('.aircare-schedules');
    await open('תזמונים');
    await schedulePanel.getByRole('button', { name: 'הוסף תזמון' }).click();
    await schedulePanel.getByLabel('שם', { exact: true }).fill('תזמון בוקר');
    await schedulePanel.getByLabel('שעה', { exact: true }).fill('08:20');
    await schedulePanel.getByRole('button', { name: 'מועדף', exact: true }).click();
    await schedulePanel.getByRole('button', { name: 'לפי שטח', exact: true }).click();
    await schedulePanel.getByRole('button', { name: 'שמור תזמון' }).click();
    await schedulePanel.getByText('תזמון בוקר', { exact: true }).waitFor();
    const edits = JSON.parse(await readFile(join(folder, 'aircare-schedule-edits.json'), 'utf8'));
    const [scheduleId, edit] = Object.entries(edits)[0];
    assert.equal(edit.value.minute, 500);
    assert.equal(edit.value.days, 127);
    assert.equal(edit.value.power, true);
    assert.deepEqual(edit.value.settings, { mode: 2, field: 'favoriteLevel', value: 4 });
    assert.equal(edit.editScope, scheduleScope + '|aircare-settings-v2');
    await writeFile(
      join(folder, 'aircare-schedule-cloud.tmp'),
      JSON.stringify({
        scope: scheduleScope,
        items: { [scheduleId]: { value: edit.value, revision: 1 } },
        processed: { [scheduleId]: { editId: edit.editId, conflict: false } },
        readAt: Date.now(),
        scheduleProtocol: 2,
      }),
    );
    await rename(join(folder, 'aircare-schedule-cloud.tmp'), join(folder, 'aircare-schedule-cloud.json'));
    await schedulePanel.getByText('מסונכרן', { exact: true }).waitFor();
    await schedulePanel.getByText('ממתין לאישור', { exact: false }).waitFor({ state: 'hidden' });
    const scheduleWrites = [];
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/api/schedules'))
        scheduleWrites.push(request.postDataJSON());
    });
    const question = schedulePanel.getByRole('dialog', { name: 'אישור פעולה' });
    for (const answer of ['ביטול', 'אישור']) {
      await schedulePanel.getByRole('button', { name: 'מחק', exact: true }).click();
      await question.getByText('להסיר את התזמון?', { exact: true }).waitFor();
      await question.getByRole('button', { name: answer, exact: true }).click();
      await question.waitFor({ state: 'hidden' });
    }
    await schedulePanel.getByText('הסרת תזמון ממתינה לאישור בענן.', { exact: true }).waitFor();
    assert.deepEqual(
      scheduleWrites.map(({ id, value }) => ({ id, value })),
      [{ id: scheduleId, value: null }],
      'only the agreed removal is sent',
    );
    await open('שליטה');
    async function externalPM(value) {
      await writeFile(join(folder, 'external-pm25.tmp'), String(value));
      await rename(join(folder, 'external-pm25.tmp'), join(folder, 'external-pm25'));
    }
    async function externalState(changes) {
      await writeFile(join(folder, 'external-state.tmp'), JSON.stringify(changes));
      await rename(join(folder, 'external-state.tmp'), join(folder, 'external-state'));
    }
    await externalState({ temperature: 21.299999 });
    await page.getByText('21.3°C', { exact: true }).waitFor();
    await externalState({ temperature: 24 });
    await page.getByText('24.0°C', { exact: true }).waitFor();
    for (const [value, quality, label] of [
      [20, 'good', 'טובה'],
      [21, 'moderate', 'בינונית'],
      [55, 'moderate', 'בינונית'],
      [56, 'poor', 'ירודה'],
      [600, 'poor', 'ירודה'],
    ]) {
      await externalPM(value);
      const reading = page.locator(`.air[data-air-quality="${quality}"]`);
      await reading.locator('.gauge strong').getByText(String(value), { exact: true }).waitFor({ timeout: 15000 });
      assert.equal(await reading.locator('.air-quality-label').textContent(), 'איכות אוויר ' + label);
      // The part of the arc that holds the reading is the only bright one, in the colour of the number.
      await page.waitForFunction(quality => {
        const bright = [...document.querySelectorAll('.gauge-segment')].filter(
          segment => getComputedStyle(segment).opacity === '1',
        );
        return (
          bright.length === 1 &&
          bright[0].dataset.band === quality &&
          getComputedStyle(bright[0]).stroke === getComputedStyle(document.querySelector('.gauge strong')).color
        );
      }, quality);
    }
    await externalPM(8);
    await page.waitForFunction(
      () => document.querySelector('.gauge strong')?.textContent === '8',
      {},
      { timeout: 15000 },
    );
    const range = page.getByRole('slider', { name: 'עוצמה מועדפת' });
    const speed = page.getByRole('slider', { name: 'מהירות מועדפת' });
    const fan = page.getByRole('group', { name: 'דרגת מאוורר' });
    assert.equal(await range.count(), 0);
    assert.equal(await speed.count(), 0);
    assert.equal(await fan.count(), 0);
    await page.getByRole('button', { name: 'מועדף', exact: true }).click();
    await range.waitFor();
    assert.equal(await range.getAttribute('aria-valuetext'), '17–28 מ״ר');
    assert.equal(await fan.count(), 0);
    await range.focus();
    await range.press('ArrowRight');
    await page.locator('.operation-toast[data-kind=success]').getByText('מצב המטהר אומת.', { exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector('input[type=range]')?.value === '5');
    assert.equal(await range.getAttribute('aria-valuetext'), '19–33 מ״ר');
    await speed.focus();
    await speed.press('ArrowRight');
    await page.waitForFunction(
      () =>
        document.querySelectorAll('input[type=range]')[1]?.value === '801' &&
        document.querySelector('input[type=range]')?.getAttribute('aria-valuetext') === 'לא נבחרה דרגה מדווחת',
    );
    assert.equal(await range.isEnabled(), true);
    await range.focus();
    await range.press('Home');
    await page.waitForFunction(
      () => document.querySelector('input[type=range]')?.getAttribute('aria-valuetext') === '5–9 מ״ר',
    );
    await externalState({ mode: null });
    await page.getByText('מצב אחרון ידוע · ממתין לקריאה עדכנית').waitFor({ timeout: 15000 });
    assert.equal(await range.count(), 1);
    assert.equal(await speed.count(), 1);
    assert.equal(await range.isDisabled(), true);
    await externalState({ mode: 2 });
    await page.getByText('מצב אחרון ידוע · ממתין לקריאה עדכנית').waitFor({ state: 'hidden', timeout: 15000 });
    await page.getByRole('button', { name: 'דרגות', exact: true }).click();
    await fan.waitFor();
    assert.equal(await range.count(), 0);
    assert.equal(await speed.count(), 0);
    assert.equal(await page.getByRole('group', { name: 'דרגה ידנית' }).count(), 0);
    await fan.getByRole('button', { name: 'גבוהה' }).click();
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.segments button')].some(
        button => button.textContent === 'גבוהה' && button.getAttribute('aria-pressed') === 'true',
      ),
    );
    await externalState({ fanLevel: null, manualLevel: 2 });
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('.segments button')].some(
          button => button.textContent === 'בינונית' && button.getAttribute('aria-pressed') === 'true',
        ),
      {},
      { timeout: 15000 },
    );
    assert.equal(await fan.count(), 1);
    await fan.getByRole('button', { name: 'גבוהה' }).click();
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.segments button')].some(
        button => button.textContent === 'גבוהה' && button.getAttribute('aria-pressed') === 'true',
      ),
    );
    await page.getByRole('button', { name: 'שינה', exact: true }).click();
    await page.locator('.operation-toast[data-kind=success]').getByText('מצב המטהר אומת.', { exact: true }).waitFor();
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.modes button')].some(
        button => button.textContent === 'שינה' && button.getAttribute('aria-pressed') === 'true',
      ),
    );
    assert.equal(await range.count(), 0);
    assert.equal(await speed.count(), 0);
    assert.equal(await fan.count(), 0);
    await add('192.168.1.21', 'מטהר שני');
    const picker = page.getByRole('group', { name: 'בחירת מטהר' });
    const firstPurifier = picker.getByRole('button', { name: /מטהר ראשון/ });
    const secondPurifier = picker.getByRole('button', { name: /מטהר שני/ });
    assert.equal(await picker.getByRole('button').count(), 2);
    assert.equal(await picker.locator('select').count(), 0);
    assert.equal(await secondPurifier.getAttribute('aria-pressed'), 'true');
    assert.equal(await firstPurifier.getAttribute('aria-pressed'), 'false');
    await page.setViewportSize({ width: 1280, height: 850 });
    // Everything about a purifier is on one screen: nothing to scroll, and the two columns end together.
    await page.waitForFunction(() => {
      const [air, history] = ['.quick-settings', '.history'].map(name =>
        (document.querySelector(name) ?? document.querySelector('.panel.air'))?.getBoundingClientRect(),
      );
      return document.documentElement.scrollHeight <= innerHeight && Math.abs(air?.bottom - history?.bottom) < 1;
    });
    const firstBox = await firstPurifier.boundingBox(),
      secondBox = await secondPurifier.boundingBox();
    assert.ok(Math.abs(firstBox.y - secondBox.y) < 2 && firstBox.x !== secondBox.x);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.setViewportSize({ width: 390, height: 850 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await page.locator('.gauge strong').innerText(), '22');
    assert.equal(await page.getByRole('button', { name: 'שינה', exact: true }).count(), 0);
    // Inject HTTP faults in the fixture service, not in Playwright routes.
    // React may cancel a read while its server handler is still waiting.
    const signal = name => writeFile(join(folder, name), '1');
    const release = name => rm(join(folder, name), { force: true });
    async function entered(name) {
      const deadline = performance.now() + 3000;
      while (performance.now() < deadline) {
        try {
          await fileAccess(join(folder, name));
          return;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        await delay(20);
      }
      assert.fail('Fixture did not enter ' + name);
    }
    const overviewGate = 'hold-overview-386af412';
    const disconnectNotice = page
      .locator('.operation-toast[data-kind=warning]')
      .filter({ hasText: 'החיבור נותק · מידע ישן' });
    await signal(overviewGate);
    try {
      await firstPurifier.click();
      await entered('entered-overview-386af412');
      await page.getByRole('heading', { name: 'מטהר ראשון' }).waitFor();
      await page.locator('.connection').filter({ hasText: 'מרענן נתונים…' }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'מועדף', exact: true }).isDisabled(), true);
      assert.equal(await disconnectNotice.count(), 0);
      assert.equal(await page.locator('.gauge strong').innerText(), '8');
      assert.equal(await firstPurifier.getAttribute('aria-pressed'), 'true');
      assert.equal(await secondPurifier.getAttribute('aria-pressed'), 'false');
    } finally {
      await release(overviewGate);
    }
    await connected.waitFor();
    await disconnectNotice.waitFor({ state: 'hidden' });

    // A pending operation must not add a row above the dashboard, and switching
    // devices must not misattribute its eventual unverified outcome.
    const dashboard = page.locator('.dashboard');
    const beforeToast = await dashboard.evaluate(element => element.getBoundingClientRect().top + scrollY);
    const toast = (kind, message) => page.locator(`.operation-toast[data-kind=${kind}]`).filter({ hasText: message });
    const pending = toast('pending', 'מבצע פעולה וממתין לאימות מהמטהר…');
    const uncertain = toast('warning', 'התוצאה לא אומתה. קראו שוב את מצב המטהר.');
    const held = 'hold-command';
    const failedFirst = 'fail-overview-386af412';
    await signal(held);
    try {
      await page.getByRole('button', { name: 'מועדף', exact: true }).click();
      await entered('entered-command');
      await pending.waitFor();
      assert.equal(await pending.getAttribute('data-kind'), 'pending');
      assert.equal(await pending.getByRole('button').count(), 0);
      assert.ok(
        Math.abs((await dashboard.evaluate(element => element.getBoundingClientRect().top + scrollY)) - beforeToast) <
          1,
      );
      const toastBox = await page.locator('.operation-toast-slot').boundingBox();
      assert.ok(toastBox.x >= 0 && toastBox.x <= 20 && Math.abs(850 - toastBox.y - toastBox.height - 16) < 2);
      assert.equal(await page.locator('main').getByText('מבצע פעולה וממתין לאימות מהמטהר…').count(), 0);
      await signal(failedFirst);
      await disconnectNotice.waitFor();
      assert.equal(await pending.count(), 1);
      assert.equal(await page.getByRole('button', { name: 'מועדף', exact: true }).isDisabled(), true);
      await secondPurifier.click();
      await page.getByRole('heading', { name: 'מטהר שני', exact: true }).waitFor();
      await connected.waitFor();
      // Current connectivity is restored; the historical warning remains until
      // explicitly acknowledged, independently of the pending command receipt.
      await release(held);
      await uncertain.waitFor();
      assert.equal(await uncertain.getAttribute('data-kind'), 'warning');
      assert.equal(await uncertain.locator('.toast-source').innerText(), 'מטהר ראשון');
      await pending.waitFor({ state: 'hidden' });
      await uncertain.getByRole('button', { name: 'אישור', exact: true }).click();
      await uncertain.waitFor({ state: 'hidden' });
      assert.equal(await disconnectNotice.isVisible(), true);
      await disconnectNotice.getByRole('button', { name: 'אישור', exact: true }).click();
      await disconnectNotice.waitFor({ state: 'hidden' });
      await connected.waitFor();
    } finally {
      await Promise.all([release(held), release(failedFirst)]);
    }
    await page.route(base + '/home', route =>
      route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<a href="/">מטהר אוויר</a>' }),
    );
    await homeLink.click();
    await page.waitForURL(base + '/home');
    const [restored] = await Promise.all([
      page.waitForRequest(request => new URL(request.url()).pathname === '/api/devices'),
      page.getByRole('link', { name: 'מטהר אוויר' }).click(),
    ]);
    assert.equal(new URL(restored.url()).searchParams.get('viewing'), '786af400');
    await page.getByRole('heading', { name: 'מטהר שני', exact: true }).waitFor();
    assert.equal(await secondPurifier.getAttribute('aria-pressed'), 'true');
    await firstPurifier.click();
    await page.getByRole('heading', { name: 'מטהר ראשון', exact: true }).waitFor();
    await page.getByRole('button', { name: 'מצב כהה' }).click();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    await page.getByRole('button', { name: 'מצב בהיר' }).click();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
    await page.getByRole('button', { name: 'רענון מצב' }).click();
    const refreshed = toast('success', 'מחובר');
    await refreshed.getByText('מחובר', { exact: true }).waitFor();
    await page.mouse.move(0, 0);
    await refreshed.waitFor({ state: 'hidden', timeout: 8000 });
    assert.deepEqual(pageErrors, []);
    if (process.env.AIRCARE_PREVIEW_SCREENSHOT) {
      await page.getByRole('button', { name: 'מצב כהה' }).click();
      await page.screenshot({ path: process.env.AIRCARE_PREVIEW_SCREENSHOT, fullPage: true });
    }
    await open('הגדרות');
    await page.getByRole('button', { name: 'הוספת מטהר' }).click();
    const wizard = page.getByRole('dialog');
    const method = wizard.getByLabel('דרך ההתחברות');
    const login = wizard.getByRole('button', { name: 'התחברות לחשבון Xiaomi' });
    await login.waitFor();
    assert.equal(await method.inputValue(), 'password');
    assert.equal(await login.isDisabled(), true);
    await wizard.getByLabel('חשבון Xiaomi (דוא״ל, טלפון או מזהה משתמש)').fill('fixture@example.test');
    assert.equal(await login.isDisabled(), true);
    const password = wizard.getByLabel('סיסמה', { exact: true });
    await password.fill('fixture-password');
    assert.equal(await password.getAttribute('type'), 'password');
    await wizard.getByRole('button', { name: 'הצגת סיסמה' }).click();
    assert.equal(await password.getAttribute('type'), 'text');
    await wizard.getByRole('button', { name: 'הסתרת סיסמה' }).click();
    assert.equal(await password.getAttribute('type'), 'password');
    await login.click();
    const captcha = wizard.getByRole('img', { name: 'תמונת האימות של Xiaomi' });
    await captcha.waitFor();
    await captcha.evaluate(image => image.decode());
    const submit = wizard.getByRole('button', { name: 'אימות והמשך' });
    assert.equal(await submit.isDisabled(), true);
    await wizard.getByLabel('הקוד שמופיע בתמונה').fill('Ab12');
    await submit.click();
    const sendCode = wizard.getByRole('button', { name: 'שליחת קוד למייל (Get code)' });
    const emailCode = wizard.getByLabel('קוד האימות מהמייל');
    await sendCode.waitFor();
    assert.equal(await emailCode.count(), 0);
    await sendCode.click();
    await emailCode.waitFor();
    assert.equal(await submit.isDisabled(), true);
    assert.equal(await wizard.getByRole('button', { name: /^שליחה חוזרת/ }).isDisabled(), true);
    await emailCode.fill('000000');
    await submit.click();
    await wizard.getByRole('alert').filter({ hasText: 'Xiaomi לא אישרה את הקוד.' }).waitFor();
    assert.equal(await emailCode.inputValue(), '');
    await emailCode.fill('012345');
    await submit.click();
    await wizard.getByLabel(/מטהר מהחשבון/).check();
    await wizard.getByLabel(/מטהר שני/).check();
    assert.equal(await wizard.getByLabel(/מטהר משותף/).isDisabled(), true);
    await wizard.getByRole('button', { name: 'ייבוא המטהרים שנבחרו' }).click();
    await wizard
      .getByRole('list', { name: 'תוצאות הייבוא' })
      .getByText('חובר ואומת מול המטהר', { exact: false })
      .first()
      .waitFor();
    if (process.env.AIRCARE_IMPORT_SCREENSHOT)
      await page.screenshot({ path: process.env.AIRCARE_IMPORT_SCREENSHOT, fullPage: true });
    await wizard.getByRole('button', { name: 'סיום ומעבר למטהרים' }).click();
    await wizard.waitFor({ state: 'hidden' });
    await firstPurifier.click();
    await page.getByRole('heading', { name: 'מטהר ראשון' }).waitFor();
    assert.equal(await page.locator('.gauge strong').innerText(), '8');

    await open('הגדרות');
    await page.getByRole('button', { name: 'הוספת מטהר' }).click();
    await method.selectOption('qr');
    const getQr = wizard.getByRole('button', { name: 'קבלת קוד QR' });
    await getQr.click();
    const qr = wizard.getByRole('img', { name: 'קוד QR להתחברות לחשבון Xiaomi' });
    await qr.waitFor();
    await qr.evaluate(image => image.decode());
    // Ensure the current-attempt polling loop has observed the pending QR,
    // not just the optimistic result of the start request, before stopping.
    for (let i = 0; i < 2; i++) {
      await page.waitForResponse(
        async response =>
          response.url() === base + '/api/xiaomi' &&
          response.request().method() === 'GET' &&
          response.ok() &&
          (await response.json()).attempt?.phase === 'qr',
      );
    }
    await stop();
    await wizard.getByText('הדפדפן ממתין לחיבור מחדש לשירות AirCare במחשב הבית.').waitFor();
    await start();
    await wizard.getByText('ניסיון ההתחברות הסתיים כשהשירות חזר לפעול. התחברו מחדש.').waitFor();
    await getQr.waitFor();
    assert.equal(await getQr.isEnabled(), true);
    assert.equal(await qr.count(), 0);
    // QR is still a supported alternative: approve a new attempt after restart
    // and verify the account inventory before disconnecting.
    await getQr.click();
    await qr.waitFor();
    await qr.evaluate(image => image.decode());
    await writeFile(join(folder, 'approve-qr'), '1');
    await wizard.getByLabel(/מטהר מהחשבון/).waitFor();
    assert.equal(await wizard.getByLabel(/מטהר משותף/).isDisabled(), true);
    await wizard.getByRole('button', { name: 'ניתוק חשבון Xiaomi' }).click();
    await getQr.waitFor();
    await method.selectOption('password');
    await login.waitFor();
    assert.equal(await login.isDisabled(), true);
    assert.equal(await password.inputValue(), '');
    await connected.waitFor();
    await wizard.getByRole('button', { name: 'סגירה', exact: true }).click();
    await secondPurifier.click();
    await open('הגדרות');
    await page.getByRole('button', { name: 'הסרת מטהר', exact: true }).click();
    const fallback = page.waitForRequest(request => new URL(request.url()).searchParams.get('viewing') === '386af412');
    await page.getByRole('button', { name: 'אישור הסרה מ־HomeHub' }).click();
    await page.getByRole('heading', { name: 'מטהר ראשון', exact: true }).waitFor();
    await fallback;
    const [reloaded] = await Promise.all([
      page.waitForRequest(request => new URL(request.url()).pathname === '/api/devices'),
      page.reload(),
    ]);
    assert.equal(new URL(reloaded.url()).searchParams.get('viewing'), '386af412');
    // Mount the actual running AirCare service (not an HTTP mock) through the
    // same authenticated HTTPS gateway used by the cloud site's iframe.
    const tls = join(folder, 'gateway');
    await testCertificate(tls);
    const access = await gatewayAccess(tls);
    const settings = {
      address: '127.0.0.1',
      hostname: 'localhost',
      port: 0,
      origin: '',
      homeOrigin: 'http://127.0.0.1:38732',
      accepts: peer => peer === '127.0.0.1',
    };
    const gateway = await listenGateway(settings, tls, access, {
      target: id => (id === 'aircare' ? base : null),
      status: () => [],
    });
    settings.origin = 'https://localhost:' + gateway.address().port;
    try {
      for (const role of ['control', 'view']) {
        const account = await access.update('set', 'aircare-' + role, role, 'aircare');
        const mounted = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 800, height: 850 } });
        try {
          // Authenticate using the same endpoint/headers as the portal; no built
          // Hub dashboard is needed for the component's browser suite.
          await mounted.goto(settings.origin);
          const loginStatus = await mounted.evaluate(
            async ({ name, accessKey }) =>
              (
                await fetch('/session', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-HomeHub-LAN': 'portal' },
                  body: JSON.stringify({ name, key: accessKey, remember: true }),
                })
              ).status,
            account,
          );
          assert.equal(loginStatus, 200);
          const errors = [];
          mounted.on('pageerror', e => errors.push(e.message));
          await mounted.goto(settings.origin + '/apps/aircare/');
          await checkShellAssets(mounted, '/apps/aircare');
          await mounted.getByRole('heading', { name: 'מטהר ראשון', exact: true }).waitFor();
          assert.equal(await mounted.getByRole('link', { name: 'דף הבית' }).getAttribute('href'), '/');
          const managed = role === 'control' ? 1 : 0;
          await mounted.locator('.connection[data-online="true"]').waitFor();
          const power = mounted.locator('.power-button');
          assert.equal(await power.isEnabled(), role === 'control');
          assert.equal(await mounted.getByRole('button', { name: 'רענון מצב' }).isEnabled(), role === 'control');
          if (role === 'control') {
            const response = mounted.waitForResponse(
              r => r.url().endsWith('/api/devices/386af412/command') && r.request().method() === 'POST',
            );
            await power.click();
            assert.equal((await response).status(), 200);
            await mounted.reload();
            await mounted.getByRole('heading', { name: 'מטהר ראשון', exact: true }).waitFor();
          }
          await mounted.getByRole('button', { name: 'הגדרות', exact: true }).click();
          assert.equal(await mounted.getByRole('button', { name: 'הוספת מטהר' }).count(), managed);
          assert.equal(await mounted.getByRole('button', { name: 'הסרת מטהר' }).count(), managed);
          await mounted.getByText('קיצורים במסך הבית', { exact: true }).click();
          await mounted.getByRole('checkbox', { name: 'מטהר ראשון' }).check();
          assert.deepEqual(
            await mounted.evaluate(() =>
              JSON.parse(decodeURIComponent(localStorage.getItem('homehub.gateway.shortcuts.v1.aircare'))),
            ),
            ['386af412'],
          );
          assert.deepEqual(errors, []);
        } finally {
          await mounted.close();
        }
      }
    } finally {
      access.shutdown();
      gateway.closeAllConnections();
      gateway.close();
    }
    assert.deepEqual(pageErrors, []);
  },
);
