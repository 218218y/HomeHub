import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { components } from '../scripts/dev/config.mts';
import { startComponent } from '../scripts/dev/server.mts';
import { answerHomeRules, cameras, rules } from './home-rules-fixture.mjs';

test('The schedules of the home are read, written and removed from one screen', { timeout: 120000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
  const server = await startComponent(components.hub, ['hub']);
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  t.after(() => browser.close());

  async function open(t, options, hash = '') {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 }, reducedMotion: 'reduce' });
    t.after(() => page.close());
    page.setDefaultTimeout(8000);
    const home = await answerHomeRules(page, options);
    await page.goto(components.hub.origin + '/' + hash);
    if (!hash) await page.locator('.plan-head > button').first().click();
    await page.locator('.plan-card').first().waitFor();
    const editor = page.locator('.plan-editor[open]');
    const save = () => editor.getByRole('button', { name: 'שמירה' }).click();
    const card = title => page.locator('.plan-card').filter({ has: page.getByRole('heading', { name: title }) });
    return { page, editor, save, card, ...home };
  }

  await t.test('nothing is asked before the part is opened', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    const asked = [];
    page.on('request', request => request.url().includes('/api/v1/home-rules') && asked.push(request.url()));
    await page.goto(components.hub.origin);
    await page.locator('.plan-head').waitFor();
    await page.waitForTimeout(300);
    assert.deepEqual(asked, []);
  });

  await t.test('a new schedule of an air conditioner goes to its application', async t => {
    const { page, editor, save, card, written } = await open(t);
    await page.getByRole('button', { name: 'תזמון חדש' }).click();
    await save();
    await editor.getByText('הוסיפו לפחות פעולה אחת').waitFor();
    await editor.getByRole('button', { name: 'מזגנים' }).click();
    await editor.getByRole('button', { name: 'סלון' }).click();
    await editor.getByLabel('שעה', { exact: true }).fill('07:15');
    await editor.getByLabel('שם').fill('בוקר טוב');
    await save();
    await card('בוקר טוב').waitFor();
    assert.equal(await editor.count(), 0);
    const [{ part, what, body }] = written;
    assert.deepEqual([written.length, part, what, body.do], [1, 'climate', 'schedules', 'create']);
    assert.deepEqual(body.value.when, { time: '07:15', days: 127 });
    assert.equal(body.value.set.power, true);
  });

  await t.test('the settings of a camera lead here, and what is chosen becomes a rule', async t => {
    const { editor, save, card, written } = await open(t, {}, '#schedules?camera=' + cameras[0]);
    await editor.getByLabel('מעקב אחר אנשים').selectOption({ index: 2 });
    await editor.getByRole('button', { name: 'תאריך אחד' }).click();
    await editor.getByLabel('תאריך').fill('2099-01-02');
    await editor.getByLabel('שם').fill('חצר');
    await save();
    await card('חצר').waitFor();
    const [{ body }] = written;
    assert.equal(body.revision, 0);
    assert.deepEqual(body.value.when, { kind: 'time', time: '20:00', date: '2099-01-02' });
    assert.deepEqual(body.value.do[0].set, { humanTracking: false });
  });

  await t.test('what is told before Shabbat and holidays is prepared for the time after them too', async t => {
    const { editor, save, card, written } = await open(t, {}, '#schedules?camera=' + cameras[0]);
    await editor.getByLabel('מעקב אחר אנשים').selectOption({ index: 2 });
    await editor.getByRole('button', { name: 'שבתות וחגים' }).click();
    await editor.getByLabel('כמה לפני השקיעה').selectOption('180');
    await editor.getByLabel('שקיעה לפי').selectOption('haifa');
    assert.equal((await editor.locator('.plan-next li').count()) >= 2, true);
    await editor.getByLabel('שם').fill('כניסה לשבת');
    await save();
    const back = editor.filter({ has: editor.page().getByRole('heading', { name: 'ומה במוצאי שבת וחג?' }) });
    await back.waitFor();
    await editor.getByLabel('כמה אחרי השקיעה').selectOption('240');
    await editor.getByLabel('שם').fill('אחרי שבת');
    await save();
    await editor.waitFor({ state: 'detached' });
    await card('אחרי שבת').waitFor();
    const rest = { kind: 'rest', of: 'all', whole: true, place: 'haifa' };
    assert.deepEqual(
      written.map(({ body }) => [body.value.when, body.value.do[0].set]),
      [
        [{ ...rest, edge: 'before', minutes: 180 }, { humanTracking: false }],
        [{ ...rest, edge: 'after', minutes: 240 }, { humanTracking: true }],
      ],
    );
    // An edit of one of them is that one alone.
    await card('אחרי שבת').getByRole('button', { name: 'עריכה' }).click();
    assert.equal(await editor.getByRole('checkbox').count(), 0);
  });

  await t.test('a schedule that gets a condition moves out of its application and does not run twice', async t => {
    const { editor, save, card, written } = await open(t);
    await card('תאורת ערב').getByRole('button', { name: 'עריכה' }).click();
    await editor.getByRole('button', { name: 'שעות ביממה' }).click();
    await editor.getByText('כולל שבתות וחגים.').waitFor();
    await editor.getByRole('button', { name: 'לא בשבת ובחג' }).click();
    await editor.getByText('לא יפעל בשבת וחג, לפי התנאי שבחרתם.').waitFor();
    await editor.getByLabel('עד כמה אחרי השקיעה').selectOption('180');
    await save();
    await editor.waitFor({ state: 'detached' });
    await card('תאורת ערב').waitFor();
    assert.deepEqual(
      written.map(({ body }) => body.do ?? body.value.name),
      ['תאורת ערב', 'delete'],
    );
    assert.equal(await card('תאורת ערב').count(), 1);
    assert.deepEqual(
      written[0].body.value.only.map(({ kind, after }) => [kind, after]),
      [
        ['hours', undefined],
        ['workdays', 180],
      ],
    );
  });

  await t.test('a rule is stopped, carried out now and removed, each after what it needs', async t => {
    const { page, card, written } = await open(t);
    const night = card('מצלמות בלילה');
    await night.getByRole('switch').click();
    await page.waitForFunction(() => document.querySelectorAll('.plan-card[data-off]').length === 3);
    assert.deepEqual([written[0].body.revision, written[0].body.value.enabled], [2, false]);
    await night.getByRole('button', { name: 'מחיקה' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'ביטול' }).click();
    assert.equal(written.length, 1);
    await night.getByRole('button', { name: 'מחיקה' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'אישור' }).click();
    await night.waitFor({ state: 'detached' });
    assert.equal(written[1].body.value, null);
  });

  await t.test('a refusal keeps the editor open with what was written in it', async t => {
    const refuse = part => part === 'climate' && { result: 'refused', reason: 'scheduleConflict' };
    const { editor, save, card } = await open(t, { refuse });
    await card('קירור לשבת').getByRole('button', { name: 'עריכה' }).click();
    await editor.getByLabel('שם').fill('שם אחר');
    await save();
    await editor.locator('footer [data-problem]').waitFor();
    assert.equal(await editor.getByLabel('שם').inputValue(), 'שם אחר');
  });

  await t.test('a rule shows the state it waits for, and the log what became of each device', async t => {
    const { page, editor, card } = await open(t);
    await card(rules[1].value.name).getByRole('button', { name: 'עריכה' }).click();
    assert.equal(await editor.getByLabel('נמשך לפחות').inputValue(), '10');
    await page.keyboard.press('Escape');
    await editor.waitFor({ state: 'detached' });
    await page.locator('.plan-runs summary').click();
    await page.locator('.plan-runs [data-problem]').first().waitFor();
    assert.equal(await page.locator('.plan-runs bdi').first().textContent(), '22:30');
    assert.equal((await page.locator('.plan-runs li').count()) >= 3, true);
  });
});
