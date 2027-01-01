import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { updateCommandWarning } from '../frontend/command-feedback.ts';
import { pulledTarget, targetAt, targetPoint } from '../frontend/dial.ts';

test('Manual command warnings resolve independently of other devices', () => {
  const empty = new Map();
  const first = updateCommandWarning(empty, 'living', 'unverified');
  assert.equal(empty.size, 0);
  assert.deepEqual([...first], [['living', 'unverified']]);
  assert.equal(updateCommandWarning(first, 'bedroom'), first);
  assert.equal(updateCommandWarning(first, 'living', 'unverified'), first);
  const both = updateCommandWarning(first, 'bedroom', 'offline');
  const replaced = updateCommandWarning(both, 'living', 'offline');
  assert.equal(both.get('living'), 'unverified');
  assert.equal(replaced.get('living'), 'offline');
  const resolved = updateCommandWarning(replaced, 'living');
  assert.deepEqual([...resolved], [['bedroom', 'offline']]);
  assert.equal(updateCommandWarning(resolved, 'bedroom').size, 0);
});

/** What the service reports about a unit that no timer turns off. */
const withoutTimer = { auto_off: 0, off_at: null, timer_failed: false };

const web = fileURLToPath(new URL('../dist/web/', import.meta.url));

test(
  'Mounted climate schedule creation is available to a controller and hidden for a viewer',
  { timeout: 30000 },
  async t => {
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH).href);
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
    t.after(() => browser.close());
    const device = {
      id: '000000000001',
      name: 'מזגן בדיקה',
      area: 'בית',
      favorite: false,
      online: true,
      ip: '192.168.1.2',
      version: 1,
      firmware: 'fixture',
      last_seen: 1700000000,
      ...withoutTimer,
      capabilities: ['power', 'mode', 'temperature', 'fan', 'vertical', 'horizontal', 'sleep', 'quiet'],
      state: { power: 0, mode: 1, temperature: 23 },
    };
    const overview = {
      devices: [device],
      schedules: [],
      groups: [],
      history: [],
      timers: [30, 45, 60, 120],
      discovery: null,
      health: null,
      display: { theme: 'light', layout: 'cards', size: 'normal', sort: 'manual', order: [], network: null },
    };
    const writes = [];
    for (const role of ['control', 'view']) {
      const page = await browser.newPage();
      try {
        await page.route('http://climate.test/apps/climate/**', async route => {
          const path = new URL(route.request().url()).pathname.replace('/apps/climate', '');
          if (path === '/api/overview') return route.fulfill({ json: overview });
          if (path === '/api/schedules' && route.request().method() === 'POST') {
            writes.push(route.request().postDataJSON());
            return route.fulfill({ json: { ok: true } });
          }
          if (path.startsWith('/api/')) return route.fulfill({ json: {} });
          if (path === '/')
            return route.fulfill({
              contentType: 'text/html',
              body: (await readFile(join(web, 'index.html'), 'utf8')).replace(
                '</head>',
                `<meta name="homehub-gateway-role" content="${role}"></head>`,
              ),
            });
          return route.fulfill({ path: join(web, path) });
        });
        await page.routeWebSocket('**/api/events', socket => socket.send(JSON.stringify(overview)));
        await page.goto('http://climate.test/apps/climate/#schedules');
        await page.getByText('מרכז התזמונים').waitFor();
        const create = page.getByRole('button', { name: 'תזמון חדש' });
        if (role === 'view') {
          assert.equal(await create.count(), 0);
          continue;
        }
        await create.click();
        await page.getByLabel('שם התזמון').fill('בדיקה');
        await page.getByRole('checkbox', { name: device.name }).check();
        await page.getByRole('combobox', { name: 'מצב עבודה', exact: true }).selectOption('4');
        await page.getByLabel('טמפרטורה', { exact: true }).fill('26');
        await page.getByRole('combobox', { name: 'מהירות מפוח', exact: true }).selectOption('3');
        await page.getByRole('combobox', { name: 'תריס אנכי', exact: true }).selectOption('9');
        await page.getByRole('combobox', { name: 'תריס אופקי', exact: true }).selectOption('4');
        await page.getByText('הגדרות נוספות', { exact: true }).click();
        await page.getByRole('combobox', { name: 'מצב שקט', exact: true }).selectOption('2');
        await page.getByRole('combobox', { name: 'מצב שינה', exact: true }).selectOption('1');
        await page.getByRole('button', { name: 'שמירת תזמון' }).click();
        await page.getByText('התזמון נשמר').waitFor();
      } finally {
        await page.close();
      }
    }
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].devices, [device.id]);
    assert.deepEqual(writes[0].action, {
      power: 1,
      mode: 4,
      temperature: 26,
      fan: 3,
      vertical: 9,
      horizontal: 4,
      quiet: 2,
      sleep: 1,
    });
  },
);

test('Every remote device keeps its own climate display', { timeout: 30_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH).href);
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  t.after(() => browser.close());
  const device = {
    id: '000000000001',
    name: 'מזגן בדיקה',
    area: 'בית',
    favorite: false,
    online: true,
    ip: '192.168.1.2',
    version: 1,
    firmware: 'fixture',
    last_seen: 1700000000,
    ...withoutTimer,
    capabilities: ['power', 'mode', 'temperature', 'fan'],
    state: { power: 0, mode: 1, temperature: 23 },
  };
  const overview = {
    devices: [device],
    schedules: [],
    groups: [],
    history: [],
    timers: [30, 45, 60, 120],
    discovery: null,
    health: null,
    display: { theme: 'light', layout: 'cards', size: 'normal', sort: 'manual', order: [], network: null },
  };
  const diagnostic = {
    version: '1',
    timezone: 'Asia/Jerusalem',
    online: 1,
    networks: [{ name: 'בית', ip: '192.168.1.5', broadcast: '192.168.1.255' }],
  };
  const writes = [];
  const bodies = [];
  const connect = async (role = 'control') => {
    const context = await browser.newContext();
    await context.route('http://climate.test/apps/climate/**', async route => {
      const path = new URL(route.request().url()).pathname.replace('/apps/climate', '');
      if (route.request().method() !== 'GET') {
        writes.push(path);
        bodies.push(route.request().postDataJSON());
      }
      if (path === '/api/diagnostics') return route.fulfill({ json: diagnostic });
      if (path === '/api/overview') return route.fulfill({ json: overview });
      if (path.startsWith('/api/')) return route.fulfill({ json: {} });
      if (path !== '/') return route.fulfill({ path: join(web, path) });
      const html = await readFile(join(web, 'index.html'), 'utf8');
      const mark = `<meta name="homehub-gateway-role" content="${role}"></head>`;
      return route.fulfill({ contentType: 'text/html', body: html.replace('</head>', mark) });
    });
    await context.routeWebSocket('**/api/events', socket => socket.send(JSON.stringify(overview)));
    const page = await context.newPage();
    const size = page.getByRole('combobox', { name: 'גודל כרטיסים' });
    const open = async () => {
      await page.goto('http://climate.test/apps/climate/#settings');
      await page.reload();
      await size.waitFor();
    };
    await open();
    return { page, size, open };
  };
  const [phone, computer] = await Promise.all([connect(), connect()]);
  const other = await phone.page.context().newPage();
  await other.goto(phone.page.url());
  const otherSize = other.getByRole('combobox', { name: 'גודל כרטיסים' });
  await otherSize.waitFor();
  await phone.size.selectOption('large');
  await other.waitForFunction(
    () => document.querySelector('select option[value="large"]')?.parentElement?.value === 'large',
  );
  await other.close();
  await phone.page.getByRole('combobox', { name: 'סדר מזגנים' }).selectOption('area');
  await Promise.all([phone.open(), computer.open()]);
  assert.equal(await phone.size.inputValue(), 'large');
  assert.equal(await phone.page.getByRole('combobox', { name: 'סדר מזגנים' }).inputValue(), 'area');
  assert.equal(await computer.size.inputValue(), 'normal');
  assert.deepEqual(writes, [], 'The display of the service itself stays as it is');
  // The network belongs to the service, and whoever controls it chooses it from every address.
  const network = page => page.getByRole('combobox', { name: 'רשת סריקה' });
  const saved = phone.page.waitForResponse(response => response.url().endsWith('/api/display'));
  await network(phone.page).selectOption('192.168.1.5');
  await saved;
  assert.deepEqual(writes, ['/api/display']);
  assert.deepEqual(bodies, [{ ...overview.display, network: '192.168.1.5' }]);
  assert.equal(await phone.size.inputValue(), 'large');
  assert.equal(await phone.page.getByRole('link', { name: 'ייצוא גיבוי' }).isVisible(), true);
  const viewer = await connect('view');
  assert.equal(await network(viewer.page).isDisabled(), true);
  assert.equal(await viewer.page.getByRole('button', { name: 'הסרה' }).isDisabled(), true);
  assert.equal(await viewer.page.getByRole('link', { name: 'ייצוא גיבוי' }).isVisible(), false);
  assert.equal(writes.length, 1);

  // A damaged store falls back to the display of the service, one choice at a time.
  await phone.page.evaluate(() =>
    localStorage.setItem('climate.device-display.v1', '{"size":"huge","sort":"favorite"}'),
  );
  await phone.open();
  assert.equal(await phone.size.inputValue(), 'normal');
  assert.equal(await phone.page.getByRole('combobox', { name: 'סדר מזגנים' }).inputValue(), 'favorite');
});

test('Climate cards show live operating states and step the reported setpoint', { timeout: 60_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH).href);
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  t.after(() => browser.close());
  // Both origins must share an explicit context: browser.newPage() owns a single-page context.
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, colorScheme: 'light' });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  const device = (index, name, state, options = {}) => ({
    id: String(index).padStart(12, '0'),
    name,
    area: 'קומה ראשונה',
    favorite: false,
    online: true,
    ip: `192.168.1.${index}`,
    version: 1,
    firmware: 'fixture',
    last_seen: 1700000000,
    ...withoutTimer,
    capabilities: ['power', 'mode', 'temperature'],
    state,
    ...options,
  });
  const cool = device(
    1,
    'סלון',
    {
      power: 1,
      mode: 1,
      temperature: 23,
      room: 25,
      outdoor: 19,
      fan: 1,
      vertical: 4,
      horizontal: 4,
      quiet: 0,
      turbo: 0,
      sleep: 0,
      display: 1,
      health: 1,
      energy: 0,
      xfan: 0,
      air: 0,
      ifeel: 0,
      lock: 0,
      timer_off: 1,
      timer_off_minutes: 30,
      fault: 'E1',
    },
    {
      favorite: true,
      capabilities: [
        'power',
        'mode',
        'temperature',
        'fan',
        'vertical',
        'horizontal',
        'quiet',
        'turbo',
        'sleep',
        'display',
        'health',
        'energy',
        'xfan',
        'air',
        'ifeel',
        'lock',
      ],
    },
  );
  const heat = device(2, 'חדר שינה', { power: 1, mode: 4, temperature: 30 });
  const off = device(3, 'מטבח', { power: 0, mode: 4, temperature: 16 }, { favorite: true });
  const offline = device(4, 'משרד', { power: 1, mode: 1, temperature: 23 }, { online: false });
  const fan = device(
    5,
    'מסדרון',
    { power: 1, mode: 3, temperature: 72, fahrenheit: true },
    { capabilities: ['power', 'mode'] },
  );
  const unknown = device(6, 'כניסה', {});
  const display = {
    theme: 'light',
    layout: 'cards',
    size: 'normal',
    sort: 'manual',
    order: ['missing'],
    network: null,
  };
  const overview = {
    devices: [cool, heat, off, offline, fan, unknown],
    display,
    schedules: [],
    groups: [],
    discovery: null,
    health: null,
    history: [],
    timers: [30, 45, 60, 120],
  };
  // Hold both initial data paths to expose the loading-to-inventory transition.
  const initialInventory = Promise.withResolvers();
  t.after(() => initialInventory.resolve());
  await page.addInitScript(() => {
    window.startupShifts = [];
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) if (!entry.hadRecentInput) window.startupShifts.push(entry.value);
    }).observe({ type: 'layout-shift', buffered: true });
  });
  const writes = [];
  const heatWrites = [];
  const displayWrites = [];
  const commandReceived = Promise.withResolvers();
  const finishCommand = Promise.withResolvers();
  const powerReceived = Promise.withResolvers();
  const finishPower = Promise.withResolvers();
  t.after(() => {
    finishCommand.resolve();
    finishPower.resolve();
  });
  await page.route('http://climate.test/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/overview') {
      await initialInventory.promise;
      return route.fulfill({ json: overview });
    }
    if (path === '/api/display' && route.request().method() === 'PUT') {
      displayWrites.push(route.request().postDataJSON());
      Object.assign(display, displayWrites.at(-1));
      return route.fulfill({ json: display });
    }
    if (path === '/api/diagnostics')
      return route.fulfill({ json: { version: 'fixture', timezone: 'Asia/Jerusalem', online: 5, networks: [] } });
    if (path === `/api/devices/${cool.id}/state`) {
      assert.equal(route.request().method(), 'PATCH');
      writes.push(route.request().postDataJSON());
      if (writes.at(-1).power === 0) {
        powerReceived.resolve();
        await finishPower.promise;
        cool.state.power = 0;
        events.send(JSON.stringify(overview));
        return route.fulfill({ json: { device: cool.id, status: 'verified' } });
      }
      if (writes.length === 1) {
        commandReceived.resolve();
        await finishCommand.promise;
        cool.state.temperature = 24;
        return route.fulfill({ json: { device: cool.id, status: 'verified' } });
      }
      return route.fulfill({ json: { device: cool.id, status: 'unverified' } });
    }
    if (path === `/api/devices/${heat.id}/state`) {
      assert.equal(route.request().method(), 'PATCH');
      const body = route.request().postDataJSON();
      heatWrites.push(body);
      Object.assign(heat.state, body);
      if (body.mode !== undefined) events.send(JSON.stringify(overview));
      return route.fulfill({ json: { device: heat.id, status: 'verified' } });
    }
    return route.fulfill({ path: join(web, path === '/' ? 'index.html' : path) });
  });
  const socketReady = Promise.withResolvers();
  page.once('pageerror', error => socketReady.reject(error));
  await page.routeWebSocket('**/api/events', socket => {
    socketReady.resolve(socket);
    void initialInventory.promise.then(() => socket.send(JSON.stringify(overview)));
  });
  await page.goto('http://climate.test/');
  const events = await socketReady.promise;
  await page.locator('.device-loading').waitFor();
  const themeButton = page.getByRole('button', { name: /^מצב (כהה|בהיר)$/ });
  const expectTheme = theme => page.locator(`html[data-theme=${theme}]`).waitFor();
  const chooseTheme = async theme => {
    if ((await page.locator('html').getAttribute('data-theme')) !== theme) await themeButton.click();
    await expectTheme(theme);
  };
  // Presentation is available during loading and independent of the backend.
  await expectTheme('light');
  assert.equal(await themeButton.isEnabled(), true);
  assert.equal(await page.locator('.device-section .device-toolbar').count(), 0);
  assert.equal(await page.locator('.device-section .bulk-actions').count(), 0);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  initialInventory.resolve();
  await page.locator('.device-grid > .device-card').first().waitFor();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const cls = await page.evaluate(() => window.startupShifts.reduce((sum, value) => sum + value, 0));
  assert.ok(cls <= 0.05, 'Delayed inventory CLS ' + cls);
  await expectTheme('light');
  await chooseTheme('dark'); // The initial server overview still says light.
  assert.equal(displayWrites.length, 0);

  // Use the real shared presentation runtime on a second origin (same host,
  // different port), so a HomeHub-wide broadcast exercises browser cookie scope.
  const home = await context.newPage();
  home.on('pageerror', error => errors.push(error.message));
  await home.route('http://climate.test:38732/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/assets/presentation.js')
      return route.fulfill({ path: join(web, path), contentType: 'text/javascript' });
    return route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html data-presentation="hub" data-theme-ports="80"><head><script src="/assets/presentation.js"></script></head><body></body></html>',
    });
  });
  await home.goto('http://climate.test:38732/');
  // The browser holds back the input of a page behind another one, by about two seconds a click.
  await page.bringToFront();
  const broadcastTheme = async theme => {
    await home.evaluate(theme => window.homeHubPresentation.set(theme), theme);
    await expectTheme(theme);
  };
  await broadcastTheme('light');
  await page.getByRole('link', { name: 'הגדרות', exact: true }).click();
  // Native selects have an implicit label containing their option text in
  // getByLabel; the accessible combobox name excludes that text.
  const themeSelect = page.getByRole('combobox', { name: 'ערכת נושא', exact: true });
  const sizeSelect = page.getByRole('combobox', { name: 'גודל כרטיסים', exact: true });
  const expectSelected = async (select, value) => {
    await select.locator(`option[value="${value}"]:checked`).waitFor({ state: 'attached' });
    assert.equal(await select.inputValue(), value);
  };
  await expectSelected(themeSelect, 'light');
  await themeSelect.selectOption('dark');
  await expectTheme('dark');
  await expectSelected(themeSelect, 'dark');
  // Wait for an unrelated change in a stale overview, then verify the setting
  // still reflects the local override, not the server's light preference.
  display.size = 'small';
  events.send(JSON.stringify(overview));
  await expectSelected(sizeSelect, 'small');
  await expectSelected(themeSelect, 'dark');
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  assert.equal(await home.locator('html').getAttribute('data-theme'), 'light');
  await broadcastTheme('light'); // A fresh global revision also resets a local override.
  await expectSelected(themeSelect, 'light');
  assert.equal(displayWrites.length, 0);
  await page.getByRole('link', { name: 'מזגנים', exact: true }).click();
  display.size = 'normal';
  events.send(JSON.stringify(overview));
  await page.locator('.device-grid[data-size=normal]').waitFor();
  const card = name =>
    page.getByRole('article').filter({ has: page.getByRole('button', { name: new RegExp(`^${name}`) }) });
  const up = name => card(name).getByRole('button', { name: 'העלאת טמפרטורה' });
  const down = name => card(name).getByRole('button', { name: 'הורדת טמפרטורה' });
  const states = [
    [cool, 'פועל · קירור'],
    [heat, 'פועל · חימום'],
    [off, 'כבוי'],
    [offline, 'לא זמין'],
    [fan, 'פועל · אוורור'],
    [unknown, 'מצב לא ידוע'],
  ];
  for (const [device, label] of states)
    await card(device.name).locator('.device-status').getByText(label, { exact: true }).waitFor();
  for (const theme of ['light', 'dark']) {
    await chooseTheme(theme);
    // The whole card has the colour of what its unit does, and the words on it are read in every colour.
    const seen = await page.locator('.device-card').evaluateAll(cards => {
      const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      const paint = (...colors) => {
        context.clearRect(0, 0, 1, 1);
        for (const color of colors) {
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
        }
        return [...context.getImageData(0, 0, 1, 1).data];
      };
      const light = ([r, g, b]) =>
        [r, g, b]
          .map(value => value / 255)
          .map(value => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
          .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
      return cards.map(card => {
        const probe = card.appendChild(document.createElement('i'));
        const color = value => {
          probe.style.color = value;
          return getComputedStyle(probe).color;
        };
        const back = paint(color('var(--card-top)'), color('var(--card-glow)'));
        const inks = ['var(--climate-ink)', 'var(--card-soft)'].map(ink => light(paint(color(ink))));
        const ground = light(back);
        probe.remove();
        return {
          tone: card.dataset.climate,
          painted: getComputedStyle(card).backgroundImage.startsWith('linear-gradient'),
          back: back.join(),
          contrast: Math.min(...inks.map(ink => (Math.max(ink, ground) + 0.05) / (Math.min(ink, ground) + 0.05))),
        };
      });
    });
    assert.deepEqual(
      seen.map(({ tone }) => tone),
      ['cool', 'heat', 'off', 'offline', 'fan', 'unknown'],
    );
    assert.equal(new Set(seen.map(({ back }) => back)).size, 4, 'three modes and one quiet colour');
    for (const { tone, painted, contrast } of seen) {
      assert.ok(painted, theme + ' ' + tone + ' has its surface');
      assert.ok(contrast >= 4.5, theme + ' ' + tone + ' ' + contrast);
    }
  }
  const toolbar = page.locator('.device-section .device-toolbar');
  const summary = toolbar.getByRole('group', { name: 'מצב כלל המזגנים' });
  await summary.getByText('6 מזגנים', { exact: true }).waitFor();
  await summary.getByText('3 פועלים', { exact: true }).waitFor();
  await summary.getByText('1 לא זמינים', { exact: true }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'המזגנים שלי', exact: true }).count(), 0);
  assert.equal(await page.getByText('שליטה באקלים בכל החדרים', { exact: true }).count(), 0);
  const assertCompactToolbar = async () => {
    const [bar, filters, counts, tools, header, grid] = await Promise.all([
      toolbar.boundingBox(),
      toolbar.locator('.device-filters').boundingBox(),
      summary.boundingBox(),
      toolbar.locator('.device-view-tools').boundingBox(),
      page.locator('.app-header').boundingBox(),
      page.locator('.device-grid').boundingBox(),
    ]);
    const centerY = box => box.y + box.height / 2;
    assert.ok(
      Math.abs(centerY(filters) - centerY(counts)) <= 2 && Math.abs(centerY(counts) - centerY(tools)) <= 2,
      'Desktop filters, global counts and view controls share one row',
    );
    assert.ok(
      tools.x + tools.width <= counts.x + 1 && counts.x + counts.width <= filters.x + 1,
      'Global counts sit between the filters and the view controls in RTL order',
    );
    assert.ok(
      bar.height <= 65 && bar.y - (header.y + header.height) <= 10 && grid.y - (bar.y + bar.height) <= 10,
      'No extra dashboard height or large gaps before the cards',
    );
  };
  await assertCompactToolbar();
  await toolbar.getByRole('button', { name: 'פועלים', exact: true }).click();
  assert.equal(await page.locator('.device-card').count(), 3);
  await summary.getByText('6 מזגנים', { exact: true }).waitFor();
  await toolbar.getByRole('button', { name: 'הכול', exact: true }).click();
  await toolbar.getByRole('textbox', { name: 'חיפוש מזגן' }).fill(cool.name);
  assert.equal(await page.locator('.device-card').count(), 1);
  await summary.getByText('3 פועלים', { exact: true }).waitFor();
  await toolbar.getByRole('textbox', { name: 'חיפוש מזגן' }).clear();
  await card(cool.name).getByText('בחדר 25°', { exact: true }).waitFor();
  await card(cool.name).getByText('מפוח · 1', { exact: true }).waitFor();
  // Cards respond to their own width: exercise every persisted card size in both themes.
  for (const theme of ['light', 'dark']) {
    await chooseTheme(theme);
    for (const size of ['small', 'normal', 'large']) {
      display.size = size;
      events.send(JSON.stringify(overview));
      await page.locator(`html[data-theme=${theme}] .device-grid[data-size=${size}]`).waitFor();
      for (const width of [320, 540, 800, 1200]) {
        await page.setViewportSize({ width, height: 800 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.equal(
          await page
            .locator('.device-card')
            .evaluateAll(cards => cards.every(element => element.scrollWidth <= element.clientWidth + 1)),
          true,
        );
        assert.equal(
          await toolbar.evaluate(
            element =>
              element.scrollWidth <= element.clientWidth + 1 &&
              [...element.querySelectorAll('button, input, .climate-summary > span')].every(child => {
                const outer = element.getBoundingClientRect(),
                  inner = child.getBoundingClientRect();
                return inner.left >= outer.left - 1 && inner.right <= outer.right + 1;
              }),
          ),
          true,
          'All toolbar controls and counters remain inside the available width',
        );
        if (width === 1200) await assertCompactToolbar();
        const step = await up(cool.name).boundingBox();
        assert.ok(step.width >= 44 && step.height >= 44);
      }
    }
  }
  display.size = 'normal';
  events.send(JSON.stringify(overview));
  await page.locator('.device-grid[data-size=normal]').waitFor();
  await page.setViewportSize({ width: 1200, height: 800 });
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
  await card(cool.name).getByRole('status').getByText('שולח פקודה…', { exact: true }).waitFor();
  assert.equal(await up(cool.name).isDisabled(), true);
  assert.equal(await down(cool.name).isDisabled(), true);
  assert.equal(await down(heat.name).isEnabled(), true);
  assert.equal(await page.getByRole('dialog').count(), 0);
  await card(cool.name).getByText('23°', { exact: true }).waitFor();
  finishCommand.resolve();
  await card(cool.name).getByRole('status').waitFor({ state: 'detached' });
  await card(cool.name).getByText('24°', { exact: true }).waitFor();
  const grid = page.locator('.device-grid');
  const gridTop = await grid.evaluate(element => element.offsetTop);
  await up(cool.name).click();
  const warning = page.locator('.operation-toast').filter({ hasText: 'הפקודה לא אומתה' });
  await warning.waitFor();
  assert.equal(await grid.evaluate(element => element.offsetTop), gridTop);
  assert.deepEqual(writes, [{ temperature: 24 }, { temperature: 25 }]);
  await card(cool.name).getByText('24°', { exact: true }).waitFor();
  assert.equal(await warning.locator('.toast-source').innerText(), cool.name);
  // A verified command for a different device must not dismiss this warning.
  await down(heat.name).click();
  await card(heat.name).getByText('29°', { exact: true }).waitFor();
  assert.equal(await warning.isVisible(), true);
  // The working mode is chosen on the card itself, and the card takes its colour.
  const rail = card(heat.name).getByRole('group', { name: 'מצב עבודה', exact: true });
  await rail.getByRole('button', { name: 'חימום', exact: true, pressed: true }).click();
  await rail.getByRole('button', { name: 'ייבוש', exact: true }).click();
  await page.locator(`.device-card[data-id="${heat.id}"][data-climate="dry"]`).waitFor();
  assert.deepEqual(heatWrites, [{ temperature: 29 }, { mode: 2 }], 'the mode that is on already sends nothing');
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await card(offline.name).getByRole('button', { name: 'קירור', exact: true }).isDisabled(), true);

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
  const dialog = page.getByRole('dialog');
  await dialog.getByText('24°', { exact: true }).waitFor();
  assert.equal(await dialog.locator('.climate-control').getAttribute('data-climate'), 'heat');
  for (const name of ['מצב עבודה', 'מהירות מפוח', 'תריס אנכי', 'תריס אופקי', 'פונקציות נוספות']) {
    await dialog.getByRole('group', { name, exact: true }).waitFor();
  }
  for (const name of ['חימום', 'מהירות 1', 'תצוגה', 'מצב בריאות']) {
    assert.equal(await dialog.getByRole('button', { name, exact: true }).getAttribute('aria-pressed'), 'true');
  }
  for (const label of ['בחדר 25°', 'בחוץ 19°', 'טיימר פנימי פעיל · כיבוי בעוד 30 דקות', 'קוד תקלה E1']) {
    await dialog.getByText(label, { exact: true }).waitFor();
  }
  await dialog.getByRole('button', { name: 'שמירת פרטים' }).waitFor();
  await dialog.getByRole('region', { name: 'פרטי המזגן' }).waitFor();
  // The daily controls stand on the right, and everything else on the left. A phone shows them first.
  const sides = async () => [
    await dialog.getByRole('region', { name: 'מצב המזגן' }).boundingBox(),
    await dialog.getByRole('group', { name: 'תריס אנכי', exact: true }).boundingBox(),
  ];
  await page.setViewportSize({ width: 1200, height: 800 });
  let [main, more] = await sides();
  assert.ok(main.x >= more.x + more.width, 'the daily controls are at the right of the rest');
  await page.setViewportSize({ width: 390, height: 800 });
  [main, more] = await sides();
  assert.ok(more.y >= main.y + main.height, 'the daily controls come before the rest');
  const daily = dialog.getByRole('region', { name: 'מצב המזגן' });
  for (const name of ['מצב עבודה', 'מהירות מפוח']) await daily.getByRole('group', { name, exact: true }).waitFor();
  for (const theme of ['light', 'dark']) {
    await broadcastTheme(theme);
    for (const width of [320, 540, 720, 1200]) {
      await page.setViewportSize({ width, height: 800 });
      assert.equal(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1), true);
      const step = await dialog.getByRole('button', { name: 'העלאת טמפרטורה' }).boundingBox();
      assert.ok(step.width >= 44 && step.height >= 44);
    }
  }
  // A setting explains itself when the mouse rests on it, when the keyboard reaches it and under a long press.
  const xfan = dialog.getByRole('button', { name: 'X-Fan', exact: true });
  const explanation = dialog.getByRole('tooltip').filter({ hasText: 'מייבש את פנים היחידה' });
  const sent = writes.length;
  assert.equal(await explanation.isVisible(), false);
  await xfan.hover();
  await explanation.waitFor();
  assert.equal(
    await xfan.evaluate(button => button.ariaDescribedByElements[0].textContent),
    await explanation.textContent(),
  );
  const [bubble, edge] = [await explanation.boundingBox(), page.viewportSize()];
  assert.ok(bubble.x >= 0 && bubble.y >= 0 && bubble.x + bubble.width <= edge.width);
  await page.keyboard.press('Escape'); // Closes the explanation, and not the window.
  await explanation.waitFor({ state: 'hidden' });
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'חיסכון', exact: true }).focus();
  await page.keyboard.press('Tab');
  await explanation.waitFor();
  await page.keyboard.press('Shift+Tab');
  await explanation.waitFor({ state: 'hidden' });
  const finger = { pointerId: 5, pointerType: 'touch', button: 0, bubbles: true };
  await xfan.dispatchEvent('pointerdown', finger);
  await explanation.waitFor();
  await xfan.dispatchEvent('pointerup', finger);
  await xfan.dispatchEvent('click'); // The end of the long press does not work the setting.
  assert.equal(writes.length, sent);
  assert.equal(await xfan.getAttribute('aria-pressed'), 'false');
  await page.mouse.move(2, 2);
  await page.mouse.down();
  await page.mouse.up();
  await dialog.waitFor({ state: 'detached' });
  await card(cool.name).getByRole('button', { name: 'שליטה מלאה' }).click();
  // The full-control view uses the same reported status and disables controls on loss of availability.
  cool.online = false;
  events.send(JSON.stringify(overview));
  await dialog.locator('.climate-control[data-climate="offline"]').waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'הפעלה או כיבוי' }).isDisabled(), true);
  assert.equal(await dialog.getByRole('button', { name: 'מהירות 1', exact: true }).isDisabled(), true);
  // Also a setting that is off for the moment can be explained.
  await page.mouse.move(2, 2);
  const at = await xfan.boundingBox();
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  await explanation.waitFor();
  await page.mouse.move(2, 2);
  await explanation.waitFor({ state: 'hidden' });
  cool.online = true;
  events.send(JSON.stringify(overview));
  await dialog.locator('.climate-control[data-climate="heat"]').waitFor();
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.mouse.click(4, 4);
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  await card(fan.name).getByRole('button', { name: 'שליטה מלאה' }).click();
  await dialog.getByText('72°F', { exact: true }).waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'העלאת טמפרטורה' }).count(), 0);
  assert.equal(await dialog.getByRole('group', { name: 'מהירות מפוח', exact: true }).count(), 0);
  await dialog.getByRole('button', { name: 'סגירה' }).click();
  await dialog.waitFor({ state: 'detached' });
  // One press on a direction sends the air there. A louvre that sweeps a part keeps sweeping, around that place.
  heat.capabilities.push(...['vertical', 'horizontal'].filter(key => !heat.capabilities.includes(key)));
  Object.assign(heat.state, { vertical: 1, horizontal: 0 });
  events.send(JSON.stringify(overview));
  await card(heat.name).getByRole('button', { name: 'שליטה מלאה' }).click();
  const louvre = dialog.getByRole('group', { name: 'תריס אנכי', exact: true });
  for (const [name, vertical] of [
    ['תחתון', 6],
    ['סריקה חלקית', 11],
    ['תנועה עליונה', 7],
    ['זווית קבועה', 2],
  ]) {
    await louvre.getByRole('button', { name, exact: true }).click();
    await dialog.locator('.climate-control[aria-busy="false"]').waitFor();
    events.send(JSON.stringify(overview));
    await louvre.getByRole('button', { name, exact: true, pressed: true }).waitFor();
    assert.deepEqual(heatWrites.at(-1), { vertical });
  }
  await dialog.getByRole('button', { name: 'סגירה' }).click();
  await dialog.waitFor({ state: 'detached' });
  const shortcut = card(cool.name).locator('.power');
  assert.equal(await shortcut.getAttribute('aria-label'), 'כיבוי סלון');
  await shortcut.click();
  await powerReceived.promise;
  assert.equal(await warning.isVisible(), true, 'An in-flight command has not resolved the warning');
  finishPower.resolve();
  await page.waitForFunction(() => document.querySelector('.device-card')?.dataset.climate === 'off');
  await summary.getByText('2 פועלים', { exact: true }).waitFor();
  assert.deepEqual(writes.at(-1), { power: 0 });
  assert.equal(await page.getByRole('dialog').count(), 0);
  // A verified command for the same device resolves only its displayed warning.
  await warning.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'מועדפים', exact: true }).click();
  await broadcastTheme('light');
  await chooseTheme('dark');
  await page.reload();
  await page.getByRole('button', { name: 'מועדפים', exact: true, pressed: true }).waitFor();
  await expectTheme('dark'); // The local override survives reload even though home and server are light.
  assert.equal(await page.locator('.device-card').count(), 2);
  const order = () =>
    page.locator('.device-grid > .device-card').evaluateAll(cards => cards.map(item => item.dataset.id));
  const from = await card(cool.name).locator('.device-status').boundingBox();
  const to = await card(off.name).locator('.device-status').boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.locator('.device-drag-preview').waitFor();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2);
  await page.locator('.device-grid > .device-card[data-id="' + off.id + '"]:first-child').waitFor();
  assert.deepEqual(display.order, ['missing']);
  const reorderSaved = page.waitForResponse(response => response.url().endsWith('/api/display'));
  await page.mouse.up();
  await reorderSaved;
  assert.deepEqual(await order(), [off.id, cool.id]);
  assert.deepEqual(display.order.slice(0, 4), ['missing', off.id, heat.id, cool.id]);
  assert.equal(await page.getByRole('dialog').count(), 0);
  await broadcastTheme('light');
  assert.deepEqual(errors, []);
});

test(
  'Climate stops offering scenes when its socket goes silent and resumes on the next snapshot',
  { timeout: 60_000 },
  async t => {
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH).href);
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.clock.install();

    const overview = {
      devices: [],
      schedules: [],
      discovery: null,
      health: null,
      history: [],
      timers: [30, 45, 60, 120],
      display: { theme: 'light', layout: 'cards', size: 'normal', sort: 'manual', order: [], network: null },
      groups: [{ id: 'evening', name: 'ערב', actions: { '000000000001': { power: 1 } }, revision: 'shown' }],
    };
    const writes = [];
    let online = true;
    await page.route('http://climate.test/**', async route => {
      const url = new URL(route.request().url());
      if (route.request().method() !== 'GET') {
        writes.push(url.pathname);
        return route.fulfill({ json: [] });
      }
      if (url.pathname === '/api/overview') return route.fulfill({ json: overview });
      if (url.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
      return route.fulfill({ path: join(web, url.pathname === '/' ? 'index.html' : url.pathname) });
    });
    const sockets = [];
    await page.routeWebSocket('ws://climate.test/api/events', socket => {
      sockets.push(socket);
      if (online) socket.send(JSON.stringify(overview));
    });
    await page.goto('http://climate.test/#groups');
    const run = page.getByRole('button', { name: 'הפעלת תרחיש' });
    await run.and(page.locator(':enabled')).waitFor();

    // Snapshots at the service's own cadence keep the page connected.
    for (let beat = 0; beat < 3; beat++) {
      await page.clock.fastForward(20_000);
      sockets.at(-1).send(JSON.stringify(overview));
      await run.and(page.locator(':enabled')).waitFor();
    }
    assert.equal(sockets.length, 1);

    // The socket stays open and says nothing.
    online = false;
    await page.clock.fastForward(46_000);
    await run.and(page.locator(':disabled')).waitFor();
    await page.getByText('החיבור נותק · מידע ישן').waitFor();

    online = true;
    for (let attempt = 0; attempt < 10 && !(await run.isEnabled()); attempt++) await page.clock.fastForward(12_000);
    await run.and(page.locator(':enabled')).waitFor();
    assert.ok(sockets.length > 1, 'recovery uses a new socket');
    assert.deepEqual(writes, [], 'losing and regaining the connection sends nothing');
  },
);

test(
  'Climate sends nothing from a confirmation that was left open while the connection dropped',
  { timeout: 60_000 },
  async t => {
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH).href);
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.clock.install();

    const overview = {
      devices: [
        {
          id: '000000000001',
          name: 'סלון',
          area: '',
          favorite: false,
          online: true,
          ip: '192.168.1.1',
          version: 1,
          firmware: 'fixture',
          last_seen: 1700000000,
          ...withoutTimer,
          capabilities: ['power'],
          state: { power: 1 },
        },
      ],
      schedules: [],
      groups: [],
      discovery: null,
      health: null,
      history: [],
      timers: [30, 45, 60, 120],
      display: { theme: 'light', layout: 'cards', size: 'normal', sort: 'manual', order: [], network: null },
    };
    const writes = [];
    let online = true;
    await page.route('http://climate.test/**', async route => {
      const url = new URL(route.request().url());
      if (route.request().method() !== 'GET') {
        writes.push(url.pathname);
        return route.fulfill({ json: [] });
      }
      if (url.pathname === '/api/overview') return online ? route.fulfill({ json: overview }) : route.abort();
      if (url.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
      return route.fulfill({ path: join(web, url.pathname === '/' ? 'index.html' : url.pathname) });
    });
    await page.routeWebSocket('ws://climate.test/api/events', socket => {
      if (online) socket.send(JSON.stringify(overview));
    });
    await page.goto('http://climate.test/');
    const off = page.getByRole('button', { name: 'כיבוי הכול' });
    await off.and(page.locator(':enabled')).waitFor();
    await off.click();
    const dialog = page.getByRole('dialog', { name: 'לכבות את כל המזגנים הרשומים?' });
    await dialog.waitFor();

    online = false;
    await page.clock.fastForward(46_000);
    await off.and(page.locator(':disabled')).waitFor({ state: 'attached' });
    await dialog.locator('button.primary').filter({ hasText: 'אישור' }).click();
    await page.getByText('אין כרגע חיבור לשירות, ולכן הפעולה לא נשלחה.').waitFor();
    assert.deepEqual(writes, []);
  },
);

test('Climate never offers to resend a command whose result is unknown', { timeout: 60_000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH).href);
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  const id = index => String(index).padStart(12, '0');
  const names = ['סלון', 'מטבח', 'משרד'];
  const devices = names.map((name, index) => ({
    id: id(index + 1),
    name,
    area: '',
    favorite: false,
    online: true,
    ip: `192.168.1.${index + 1}`,
    version: 1,
    firmware: 'fixture',
    last_seen: 1700000000,
    ...withoutTimer,
    capabilities: ['power'],
    state: { power: 0 },
  }));
  const actions = Object.fromEntries(devices.map(device => [device.id, { power: 1 }]));
  const overview = {
    devices,
    schedules: [],
    discovery: null,
    health: null,
    history: [],
    timers: [30, 45, 60, 120],
    display: { theme: 'light', layout: 'cards', size: 'normal', sort: 'manual', order: [], network: null },
    groups: [{ id: 'evening', name: 'ערב', actions, revision: 'shown' }],
  };
  const row = (index, status, state, retryable) => ({
    device: id(index),
    status,
    outcome: { state, code: status, retryable },
  });
  const sent = [];
  const replies = [];
  await page.route('http://climate.test/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/overview') return route.fulfill({ json: overview });
    if (url.pathname === '/api/groups/evening/execute') {
      sent.push({ revision: url.searchParams.get('revision'), only: route.request().postDataJSON() });
      return route.fulfill(replies.shift());
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
    return route.fulfill({ path: join(web, url.pathname === '/' ? 'index.html' : url.pathname) });
  });
  await page.routeWebSocket('ws://climate.test/api/events', socket => socket.send(JSON.stringify(overview)));
  await page.goto('http://climate.test/#groups');
  const run = page.getByRole('button', { name: 'הפעלת תרחיש' });
  const report = page.getByRole('dialog', { name: 'תוצאות הפעולה' });
  const retry = report.getByRole('button', { name: /ניסיון חוזר/ });
  const close = async () => {
    await page.keyboard.press('Escape');
    await report.waitFor({ state: 'detached' });
  };

  // A malformed success, a proxy page and a row for a foreign device all leave every result unknown.
  for (const reply of [
    { json: null },
    { status: 200, contentType: 'text/html', body: '<html>gateway</html>' },
    { status: 502, contentType: 'text/html', body: 'Bad gateway' },
    { json: [row(9, 'verified', 'verified', false)] },
    { json: [row(1, 'verified', 'rejected', false)] },
  ]) {
    replies.push(reply);
    await run.click();
    await report.waitFor();
    assert.equal(await report.getByText('התוצאה לא ידועה', { exact: true }).count(), 3);
    assert.equal(await retry.count(), 0);
    await close();
  }

  // A device the reply omits is unknown; only the proven pre-dispatch failure is retryable.
  replies.push({ json: [row(1, 'unverified', 'uncertain', false), row(2, 'offline', 'rejected', true)] });
  await run.click();
  await report.waitFor();
  await report.getByText('התוצאה לא ידועה', { exact: true }).waitFor();
  replies.push({ json: [row(2, 'verified', 'verified', false)] });
  await retry.click();
  await report.getByText('בוצע ואומת', { exact: true }).waitFor();
  assert.deepEqual(sent.at(-1), { revision: 'shown', only: [id(2)] });
  await retry.waitFor({ state: 'detached' });
  await report.getByRole('note').waitFor();
  await close();

  // A scene edited elsewhere is refused outright and produces no results.
  replies.push({ status: 409, headers: { 'X-HomeHub-Dispatch': 'none' }, json: { detail: 'התרחיש השתנה מאז שהוצג.' } });
  await run.click();
  await page.getByText('התרחיש השתנה מאז שהוצג.').waitFor();
  assert.equal(await report.count(), 0);
  assert.equal(replies.length, 0);
  assert.deepEqual(errors, []);
});

test('The arc gives every target its own place, and a pull does not leap over its opening', () => {
  for (let target = 16; target <= 30; target++) {
    const { x, y } = targetPoint(target);
    assert.equal(targetAt(x, y), target);
    // A pointer beside the arc, nearer or farther, means the same target.
    assert.equal(targetAt(100 + (x - 100) * 0.6, 100 + (y - 100) * 0.6), target);
  }
  assert.deepEqual([targetAt(90, 190), targetAt(110, 190)], [16, 30], 'the opening belongs to its nearer end');
  assert.deepEqual([pulledTarget(30, 16), pulledTarget(16, 30), pulledTarget(23, 24)], [30, 16, 24]);
});

test('The target is pulled along the arc of a card and of the full control, with a mouse and with a touch', async t => {
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH).href);
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  t.after(() => browser.close());
  const open = async options => {
    const context = await browser.newContext({ colorScheme: 'light', ...options });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const devices = [1, 2, 3].map(index => ({
      id: String(index).padStart(12, '0'),
      name: 'מזגן ' + index,
      area: 'בית',
      favorite: false,
      online: index !== 3,
      ip: '192.168.1.' + index,
      version: 1,
      firmware: 'fixture',
      last_seen: 1700000000,
      ...withoutTimer,
      capabilities: ['power', 'mode', 'temperature'],
      state: { power: 1, mode: 1, temperature: 22 },
    }));
    const overview = {
      devices,
      schedules: [],
      groups: [],
      history: [],
      timers: [30, 45, 60, 120],
      discovery: null,
      health: null,
      display: { theme: 'light', layout: 'cards', size: 'normal', sort: 'manual', order: [], network: null },
    };
    const writes = [];
    const answer = { hold: undefined };
    await page.route('http://climate.test/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/overview') return route.fulfill({ json: overview });
      if (route.request().method() === 'PATCH') {
        const device = devices.find(item => path.includes(item.id));
        const action = route.request().postDataJSON();
        writes.push([device.name, action]);
        await answer.hold;
        Object.assign(device.state, action);
        return route.fulfill({ json: { device: device.id, status: 'verified' } });
      }
      return route.fulfill({ path: join(web, path === '/' ? 'index.html' : path) });
    });
    await page.routeWebSocket('**/api/events', socket => socket.send(JSON.stringify(overview)));
    await page.goto('http://climate.test/');
    const card = index => page.locator('.device-card').nth(index);
    await card(0).waitFor();
    /** Where a target stands on the arc inside `scope`, in the page. */
    const place = async (scope, target) => {
      const box = await scope.locator('.temperature-arc').boundingBox();
      const point = targetPoint(target);
      return [box.x + (point.x / 200) * box.width, box.y + (point.y / 156) * box.height];
    };
    const target = scope => scope.locator('.temperature bdi').innerText();
    return { context, page, card, place, target, writes, answer };
  };

  await t.test('mouse', async () => {
    const { page, card, place, target, writes, answer } = await open({ viewport: { width: 1200, height: 900 } });
    const first = card(0);
    await page.mouse.move(...(await place(first, 22)));
    await page.mouse.down();
    await page.mouse.move(...(await place(first, 24)), { steps: 4 });
    await page.mouse.move(...(await place(first, 26)), { steps: 4 });
    assert.match(await target(first), /^26/, 'the number follows the pointer');
    assert.deepEqual(writes, [], 'nothing is sent while the arc is held');
    const release = Promise.withResolvers();
    answer.hold = release.promise;
    await page.mouse.up();
    await first.getByText('שולח פקודה…').waitFor();
    assert.match(await target(first), /^26/, 'the number stays while the command is on its way');
    assert.equal(await first.locator('.arc-grip').count(), 0, 'no second pull before the answer');
    release.resolve();
    await first.locator('.arc-grip').waitFor();
    assert.match(await target(first), /^26/);
    assert.deepEqual(writes, [['מזגן 1', { temperature: 26 }]]);
    assert.equal(await page.locator('dialog[open]').count(), 0, 'a pull does not open the full control');

    // A press on the grip changes nothing, and a press on the arc is one command.
    const [x, y] = await place(first, 26);
    await page.mouse.click(x + 14, y + 6);
    await page.mouse.click(...(await place(first, 19)));
    await first.getByText('19', { exact: false }).first().waitFor();
    await first.locator('.arc-grip').waitFor();
    assert.deepEqual(writes.slice(1), [['מזגן 1', { temperature: 19 }]]);
    assert.equal(await page.locator('dialog[open]').count(), 0);

    // Past the end of the arc the target stays at the end.
    await page.mouse.move(...(await place(first, 19)));
    await page.mouse.down();
    await page.mouse.move(...(await place(first, 16)), { steps: 4 });
    await page.mouse.move(...(await place(first, 30)), { steps: 1 });
    assert.match(await target(first), /^16/);
    await page.mouse.up();
    await first.locator('.arc-grip').waitFor();
    assert.deepEqual(writes.at(-1), ['מזגן 1', { temperature: 16 }]);

    assert.equal(await card(2).locator('.arc-grip, .arc-reach').count(), 0, 'a unit that is away has no grip');
    const count = writes.length;
    await page.mouse.click(...(await place(card(2), 28)));
    assert.equal(writes.length, count);

    await card(1).getByRole('button', { name: 'שליטה מלאה' }).click();
    const dialog = page.locator('dialog[open]');
    await dialog.locator('.arc-grip').waitFor();
    await page.mouse.move(...(await place(dialog, 22)));
    await page.mouse.down();
    await page.mouse.move(...(await place(dialog, 25)), { steps: 6 });
    await page.mouse.up();
    await dialog.locator('.arc-grip').waitFor();
    assert.deepEqual(writes.slice(count), [['מזגן 2', { temperature: 25 }]]);
  });

  await t.test('touch', async () => {
    const { context, page, card, place, target, writes } = await open({
      viewport: { width: 390, height: 700 },
      hasTouch: true,
      isMobile: true,
    });
    const session = await context.newCDPSession(page);
    const touch = (type, point) =>
      session.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [{ x: point[0], y: point[1] }] : [] });
    const swipe = async (from, to) => {
      await touch('touchStart', from);
      for (let step = 1; step <= 8; step++)
        await touch('touchMove', [from[0] + ((to[0] - from[0]) * step) / 8, from[1] + ((to[1] - from[1]) * step) / 8]);
      await touch('touchEnd');
    };
    const first = card(0);
    // The grip stands on the steep side of the arc. Pulling it down must not scroll the page instead.
    await swipe(await place(first, 22), await place(first, 18));
    await first.locator('.arc-grip').waitFor();
    assert.deepEqual(writes, [['מזגן 1', { temperature: 18 }]]);
    assert.equal(await page.evaluate(() => scrollY), 0);
    // A swipe that only begins on the arc scrolls the page and changes nothing.
    const [x, y] = await place(first, 27);
    await swipe([x, y], [x, y - 160]);
    await page.waitForFunction(() => scrollY > 40);
    assert.match(await target(first), /^18/);
    assert.equal(writes.length, 1);
  });
});

test('A unit gets its timer in one press, keeps shortcuts, and can end every run', async t => {
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH).href);
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const unit = (id, name, state, options) => ({
    ...{ id, name, area: 'קומה ראשונה', favorite: false, online: true, ip: '192.168.1.2', version: 1 },
    ...{ firmware: 'fixture', last_seen: 1700000000, capabilities: ['power', 'mode', 'temperature'], state },
    ...{ ...withoutTimer, ...options },
  });
  const salon = unit('000000000001', 'סלון', { power: 0, mode: 1, temperature: 23 });
  const kitchen = unit('000000000002', 'מטבח', { power: 1, mode: 1, temperature: 23 });
  const overview = {
    ...{
      devices: [salon, kitchen],
      schedules: [],
      groups: [],
      history: [],
      timers: [30, 45],
      discovery: null,
      health: null,
    },
    display: { theme: 'light', layout: 'cards', size: 'normal', sort: 'manual', order: [], network: null },
  };
  const writes = [];
  let events;
  await page.route('http://climate.test/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/overview') return route.fulfill({ json: overview });
    if (!path.startsWith('/api/')) return route.fulfill({ path: join(web, path === '/' ? 'index.html' : path) });
    const body = request.postDataJSON();
    writes.push([request.method(), path, body]);
    if (path === '/api/timers') overview.timers = body.minutes.toSorted((a, b) => a - b);
    if (path.endsWith('/auto-off')) salon.auto_off = body.minutes;
    if (path.endsWith('/timer')) {
      if (body.minutes) salon.state.power = 1;
      salon.off_at = body.minutes ? Date.now() / 1000 + body.minutes * 60 : null;
    }
    events.send(JSON.stringify(overview));
    return route.fulfill({ json: path.endsWith('/timer') ? { device: salon.id, status: 'verified' } : {} });
  });
  await page.routeWebSocket('**/api/events', socket => {
    events = socket;
    socket.send(JSON.stringify(overview));
  });
  await page.goto('http://climate.test/');
  const button = page.getByRole('button', { name: /סלון$/ }).and(page.locator('.timer-link'));
  await button.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('heading', { name: 'הפעלה, וכיבוי אחרי' }).waitFor();

  // Digits replace what is in the field, and stay as they are typed until it is left.
  const [hours, minutes] = ['שעות', 'דקות'].map(name => dialog.getByLabel(name, { exact: true }).first());
  const shown = async () => [await hours.inputValue(), await minutes.inputValue()];
  await minutes.click();
  await page.keyboard.type('2');
  assert.deepEqual(await shown(), ['0', '2']);
  await page.keyboard.type('0');
  assert.deepEqual(await shown(), ['0', '20']);
  await minutes.click();
  await page.keyboard.type('90');
  assert.deepEqual(await shown(), ['0', '90']);
  await page.keyboard.press('Tab');
  assert.deepEqual(await shown(), ['1', '30']);
  await minutes.click();
  await page.keyboard.press('ArrowUp');
  assert.deepEqual(await shown(), ['1', '31']);

  // A length of its own is started, and can be kept for the next time.
  await hours.fill('1');
  await minutes.fill('15');
  await dialog.getByRole('button', { name: 'שמירה כקיצור' }).click();
  await dialog.getByRole('button', { name: 'שעה ו־15 דק׳' }).waitFor();
  assert.deepEqual(writes, [['PUT', '/api/timers', { minutes: [30, 45, 75] }]]);
  await dialog.getByRole('button', { name: 'עריכת הזמנים' }).click();
  await dialog.getByRole('button', { name: 'הסרת 30 דק׳' }).click();
  await dialog.getByRole('button', { name: 'הסרת 30 דק׳' }).waitFor({ state: 'detached' });
  await dialog.getByRole('button', { name: 'סיום עריכה' }).click();
  assert.deepEqual(writes.at(-1), ['PUT', '/api/timers', { minutes: [45, 75] }]);

  // The end after every turn on is a setting, and starts nothing now.
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'שמירה', exact: true }).click();
  await dialog.getByText('כרגע: שעה אחרי כל הדלקה').waitFor();
  assert.deepEqual(writes.at(-1), ['PUT', `/api/devices/${salon.id}/auto-off`, { minutes: 60 }]);
  assert.equal(salon.state.power, 0);
  const directory = process.env.HOMEHUB_TIMER_SCREENSHOTS;
  if (directory) await page.screenshot({ path: join(directory, 'timer-off.png') });

  // One press starts, and the card tells what is left.
  await dialog.getByRole('button', { name: '45 דק׳' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(writes.at(-1), ['PATCH', `/api/devices/${salon.id}/timer`, { minutes: 45 }]);
  await button.getByText('45 דק׳').waitFor();
  assert.equal(await button.getAttribute('aria-label'), 'כיבוי בעוד 45 דק׳ · סלון');
  await page.waitForFunction(() => !document.querySelector('.timer-link').disabled);
  if (directory) {
    for (const [width, height] of [
      [390, 844],
      [1200, 800],
    ])
      for (const theme of ['light', 'dark']) {
        await page.setViewportSize({ width, height });
        await page.evaluate(theme => (document.documentElement.dataset.theme = theme), theme);
        await page.screenshot({ path: join(directory, `cards-${width}-${theme}.png`) });
        await button.click();
        await page.screenshot({ path: join(directory, `timer-${width}-${theme}.png`) });
        await dialog.getByRole('button', { name: 'סגירה' }).click();
      }
    await page.setViewportSize({ width: 390, height: 844 });
  }
  // The page counts without a message from the service.
  salon.off_at = Date.now() / 1000 + 44 * 60 + 2;
  events.send(JSON.stringify(overview));
  await button.getByText('45 דק׳').waitFor();
  await button.getByText('44 דק׳').waitFor({ timeout: 9000 });
  salon.timer_failed = true;
  events.send(JSON.stringify(overview));
  await button.click();
  await dialog.getByText('ייכבה בעוד 44 דק׳').waitFor();
  await dialog.getByRole('alert').waitFor();
  assert.equal(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth), true);
  await dialog.getByRole('button', { name: 'ביטול הטיימר' }).click();
  await page.getByRole('button', { name: 'טיימר כיבוי · סלון' }).waitFor();
  assert.deepEqual(writes.at(-1)[2], { minutes: 0 });
  assert.equal(salon.state.power, 1, 'a cancelled timer leaves the unit on');
  const calls = writes.length;
  await page.getByRole('button', { name: 'טיימר כיבוי · סלון' }).click();
  await dialog.getByText('תזמון חד־פעמי לפי תאריך ושעה').click();
  await dialog.getByRole('button', { name: 'בחירת שעת כיבוי' }).click();
  await page.locator('input[type="datetime-local"][required]').waitFor();
  assert.equal(writes.length, calls);
  assert.deepEqual(errors, []);
});
