import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { components } from '../scripts/dev/config.mts';
import { startComponent } from '../scripts/dev/server.mts';
import { answerProblems, exampleProblems } from './home-problems-fixture.mjs';

test('What went wrong is told at the top of the home page and kept in the log', { timeout: 120000 }, async t => {
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
  const server = await startComponent(components.hub, ['hub']);
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  t.after(() => browser.close());

  async function open(t, list, path = '/') {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 }, reducedMotion: 'reduce' });
    t.after(() => page.close());
    page.setDefaultTimeout(8000);
    const state = await answerProblems(page, list);
    await page.goto(components.hub.origin + path);
    return { page, state, sign: page.locator('.home-alert'), window: page.locator('.problem-dialog[open]') };
  }

  await t.test('the sign opens what nobody has read, and is gone once it was read', async t => {
    const { page, state, sign, window } = await open(t);
    await sign.click();
    assert.deepEqual(await window.locator('.problem strong').allTextContents(), [
      'השעון של המחשב מפגר',
      'נעילת ילדים לפני שבת',
    ]);
    await window.getByText('ההפרש: 4.8 שניות.').waitFor();
    await window.getByText('מטהר חדר ילדים: המכשיר לא היה זמין').waitFor();
    // Closing the window is not reading it.
    await page.keyboard.press('Escape');
    await window.waitFor({ state: 'hidden' });
    assert.equal(await sign.isVisible(), true);
    state.refuse = true;
    await sign.click();
    await window.getByRole('button', { name: 'קראתי' }).click();
    await window.getByRole('alert').waitFor();
    state.refuse = false;
    await window.getByRole('button', { name: 'קראתי' }).click();
    await sign.waitFor({ state: 'detached' });
    assert.deepEqual(state.marks, [7]);
  });

  await t.test('a home in order shows no sign, and neither do old and technical faults', async t => {
    const list = exampleProblems();
    list.problems = list.problems.filter(problem => problem.seen || !problem.open);
    const answered = open(t, list);
    const { page, sign } = await answered;
    await page.waitForResponse('**/api/v1/system/problems');
    await page.waitForTimeout(300);
    assert.equal(await sign.count(), 0);
  });

  await t.test('the log keeps everything, tells it apart and can be copied', async t => {
    const { page, state } = await open(t, undefined, '/manage/#problems');
    const panel = page.locator('#problems');
    await panel.locator('.problem').first().waitFor();
    assert.equal(await panel.locator('> .problem-list > .problem').count(), 2);
    await panel.getByText('תקלות קודמות (2)').click();
    await panel.getByText('קירור בבוקר').waitFor();
    await panel.getByText('רישום טכני לתיקון התוכנה (1)').click();
    await panel.getByText('41 פעמים').waitFor();
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async text => void (globalThis.copied = text) },
      });
    });
    await panel.getByRole('button', { name: 'העתקת הרישום' }).click();
    await panel.getByText('הרישום הועתק.').waitFor();
    const copied = await page.evaluate(() => globalThis.copied);
    assert.match(copied, /fault climate log\.local_home\.supervision TimeoutError x41/);
    assert.match(copied, /dreame L20 Ultra: rejected/);
    await page.evaluate(() => {
      navigator.clipboard.writeText = async () => {
        throw new Error('denied');
      };
    });
    await panel.getByRole('button', { name: 'העתקת הרישום' }).click();
    const manual = panel.getByRole('textbox', { name: 'רישום להעתקה ידנית' });
    await manual.waitFor();
    assert.equal(await manual.inputValue(), copied);
    await page.waitForFunction(
      () =>
        document.activeElement instanceof HTMLTextAreaElement &&
        document.activeElement.selectionEnd === document.activeElement.value.length,
    );
    await panel.getByRole('button', { name: 'סימון שהכול נקרא' }).click();
    await panel.getByText('סומן כנקרא.').waitFor();
    assert.deepEqual(state.marks, [7]);
    // A condition that still lasts stays in sight, also after it was read.
    await panel.locator('> .problem-list > .problem', { hasText: 'השעון' }).waitFor();
    await panel.locator('> .problem-list > .problem', { hasText: 'נעילת ילדים' }).waitFor({ state: 'detached' });
  });
});
