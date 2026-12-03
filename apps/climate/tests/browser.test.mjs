import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const web = fileURLToPath(new URL('../dist/web/', import.meta.url));

test('Climate cards show live operating states and step the reported setpoint', { timeout: 25_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH).href);
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  const device = (index, name, state, options = {}) => ({
    id: String(index).padStart(12, '0'), name, area: 'קומה ראשונה', favorite: false, online: true,
    ip: `192.168.1.${index}`, version: 1, firmware: 'fixture', last_seen: 1700000000,
    capabilities: ['power', 'mode', 'temperature'], state, ...options,
  });
  const cool = device(1, 'סלון', { power: 1, mode: 1, temperature: 23, room: 25, fan: 1 });
  const heat = device(2, 'חדר שינה', { power: 1, mode: 4, temperature: 30 });
  const off = device(3, 'מטבח', { power: 0, mode: 4, temperature: 16 });
  const offline = device(4, 'משרד', { power: 1, mode: 1, temperature: 23 }, { online: false });
  const fan = device(5, 'מסדרון', { power: 1, mode: 3, temperature: 72, fahrenheit: true }, { capabilities: ['power', 'mode'] });
  const unknown = device(6, 'כניסה', {});
  const display = { theme: 'light', layout: 'cards', size: 'normal', sort: 'manual', order: [], network: null };
  const overview = { devices: [cool, heat, off, offline, fan, unknown], display, schedules: [], groups: [],
    discovery: null, health: null, history: [] };
  const writes = [];
  const commandReceived = Promise.withResolvers();
  const finishCommand = Promise.withResolvers();
  await page.route('http://climate.test/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/overview') return route.fulfill({ json: overview });
    if (path === `/api/devices/${cool.id}/state`) {
      assert.equal(route.request().method(), 'PATCH');
      writes.push(route.request().postDataJSON());
      if (writes.length === 1) {
        commandReceived.resolve();
        await finishCommand.promise;
        cool.state.temperature = 24;
        return route.fulfill({ json: { device: cool.id, status: 'verified' } });
      }
      return route.fulfill({ json: { device: cool.id, status: 'unverified' } });
    }
    return route.fulfill({ path: join(web, path === '/' ? 'index.html' : path) });
  });
  const socketReady = Promise.withResolvers();
  await page.routeWebSocket('**/api/events', socket => {
    socket.send(JSON.stringify(overview));
    socketReady.resolve(socket);
  });
  await page.goto('http://climate.test/');
  const events = await socketReady.promise;
  const card = name => page.getByRole('article').filter({ has: page.getByRole('button', { name: new RegExp(`^${name}`) }) });
  const up = name => card(name).getByRole('button', { name: 'העלאת טמפרטורה' });
  const down = name => card(name).getByRole('button', { name: 'הורדת טמפרטורה' });
  const states = [[cool, 'פועל · קירור'], [heat, 'פועל · חימום'], [off, 'כבוי'], [offline, 'לא זמין'], [fan, 'פועל · אוורור'], [unknown, 'מצב לא ידוע']];
  for (const [device, label] of states) await card(device.name).locator('.device-status').getByText(label, { exact: true }).waitFor();
  for (const theme of ['light', 'dark']) {
    display.theme = theme;
    events.send(JSON.stringify(overview));
    await page.locator(`html[data-theme=${theme}]`).waitFor();
    const colors = await Promise.all([cool, heat, off].map(device => card(device.name).evaluate(element => getComputedStyle(element).backgroundColor)));
    assert.equal(new Set(colors).size, 3);
  }
  assert.equal(await up(heat.name).isDisabled(), true);
  assert.equal(await down(off.name).isDisabled(), true);
  assert.equal(await up(off.name).isEnabled(), true);
  assert.equal(await up(offline.name).isDisabled(), true);
  assert.equal(await down(offline.name).isDisabled(), true);
  assert.equal(await up(unknown.name).isDisabled(), true);
  assert.equal(await up(fan.name).count(), 0);
  await card(fan.name).getByText('72°F').waitFor();

  await up(cool.name).click();
  await commandReceived.promise;
  assert.deepEqual(writes, [{ temperature: 24 }]);
  assert.equal(await up(cool.name).isDisabled(), true);
  assert.equal(await down(cool.name).isDisabled(), true);
  assert.equal(await down(heat.name).isEnabled(), true);
  assert.equal(await page.getByRole('dialog').count(), 0);
  await card(cool.name).getByText('23°', { exact: true }).waitFor();
  finishCommand.resolve();
  await card(cool.name).getByText('24°', { exact: true }).waitFor();
  await up(cool.name).click();
  await page.getByText('הפקודה לא אומתה', { exact: true }).waitFor();
  assert.deepEqual(writes, [{ temperature: 24 }, { temperature: 25 }]);
  await card(cool.name).getByText('24°', { exact: true }).waitFor();

  cool.state.mode = 4;
  display.layout = 'list';
  events.send(JSON.stringify(overview));
  await page.locator('.device-grid.list').waitFor();
  await card(cool.name).getByText('פועל · חימום', { exact: true }).waitFor();
  for (const width of [1200, 720, 320]) {
    await page.setViewportSize({ width, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const button = await up(cool.name).boundingBox();
    assert.ok(button.width >= 44 && button.height >= 44);
  }
  await card(cool.name).getByRole('button', { name: 'שליטה מלאה' }).click();
  await page.getByRole('dialog').getByText('24°', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});
