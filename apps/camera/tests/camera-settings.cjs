const assert = require('node:assert/strict');

async function exerciseCameraSettings(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 390, height: 820 } });
  page.setDefaultTimeout(8000);
  const ids = ['4'.repeat(24), '5'.repeat(24), '6'.repeat(24)];
  const roomFor = index => (index === 1 ? 'חצר' : 'כניסה');
  const account = 'a'.repeat(64);
  const key = 'fixture-challenge';
  const errors = [];
  const requests = [];
  const editorReply = Promise.withResolvers();
  const accountReply = Promise.withResolvers();
  let accountReads = 0;
  let healthy = false;
  let alias = '';
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/cameras', route =>
    route.fulfill({
      json: {
        cameras: ids.map((id, index) => ({
          id,
          name: 'Camera ' + (index + 1),
          alias: index ? '' : alias,
          room: roomFor(index),
        })),
        inventoryAvailable: true,
        go2rtcAvailable: true,
      },
    }),
  );
  await page.route('**/api/cameras/presentation', route =>
    route.fulfill({
      json: {
        labels: Object.fromEntries(ids.map((id, index) => [id, { alias: index ? '' : alias, room: roomFor(index) }])),
        issue: null,
      },
    }),
  );
  await page.route('**/health', route =>
    healthy
      ? route.fulfill({
          json: {
            go2rtc: { available: true, streamsReadable: true, version: '1.2.3' },
            device: { sessions: 0, processes: 0 },
          },
        })
      : route.fulfill({ status: 503 }),
  );
  await page.route('**/api/cameras/*/presentation', async route => {
    assert.equal(route.request().method(), 'PATCH');
    assert.equal(route.request().headers()['x-camera-action'], 'presentation');
    const fields = route.request().postDataJSON();
    assert.deepEqual(fields, { alias: 'Front door', room: 'כניסה', expected: { alias: '', room: 'כניסה' } });
    await editorReply.promise;
    alias = fields.alias;
    await route.fulfill({ json: fields });
  });
  await page.route('**/api/xiaomi-account', async route => {
    if (++accountReads === 1) {
      await accountReply.promise;
      return route.fulfill({ json: { accounts: 5 } }).catch(() => {});
    }
    return route.fulfill({
      json: { accounts: 1, saved: [{ id: account, region: 'de', suffix: '45', state: 'complete' }] },
    });
  });
  await page.route('**/api/xiaomi-account/saved/' + account, route => {
    requests.push(route.request().method());
    return route.fulfill({ json: { removed: true } });
  });
  await page.route('**/api/xiaomi-account/signin', async route => {
    assert.equal(route.request().headers()['x-camera-action'], 'xiaomi-account');
    const body = route.request().postDataJSON();
    requests.push(body.action);
    if (body.action === 'start') {
      assert.deepEqual(body, { action: 'start', region: 'de', username: 'fixture', password: 'fixture-value' });
      return route.fulfill({ json: { state: 'captcha', key, image: 'data:image/png;base64,iVBORw0KGgo=' } });
    }
    assert.equal(body.key, key);
    if (body.action === 'cancel') {
      return route.fulfill({ json: {} });
    }
    assert.deepEqual(body, { action: 'answer', code: '1234', key });
    return route.fulfill({ json: { state: 'verify', key } });
  });
  const menu = page.locator('.view-settings > summary');
  try {
    await page.goto(origin + '/cameras/');
    const cards = page.locator('.camera-card');
    await cards.nth(2).waitFor();
    const visible = page.locator('.camera-card:visible');
    const order = () => visible.evaluateAll(items => items.map(item => item.dataset.id));
    const rooms = page.getByRole('navigation', { name: 'חדרי מצלמות' });
    const all = rooms.getByRole('button', { name: 'הכל', exact: true });
    const entrance = rooms.getByRole('button', { name: 'כניסה', exact: true });
    const yard = rooms.getByRole('button', { name: 'חצר', exact: true });
    const centreY = box => box.y + box.height / 2;
    const homeY = centreY(await page.locator('.brand-mark').boundingBox());
    for (const target of [all, yard, page.locator('#start-all'), menu]) {
      assert.ok(Math.abs(centreY(await target.boundingBox()) - homeY) <= 1, 'room tabs and toolbar share a row');
    }
    assert.equal(await all.getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await order(), ids);
    assert.equal(await page.locator('.camera-room-heading').count(), 0);
    const top = (await visible.first().boundingBox()).y;
    await yard.click();
    assert.equal(await yard.getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await order(), [ids[1]]);
    assert.equal((await visible.first().boundingBox()).y, top);
    await entrance.click();
    assert.deepEqual(await order(), [ids[0], ids[2]]);
    await menu.click();
    await page.locator('#reorder').click();
    await visible.first().locator('[data-action=next]').click();
    assert.deepEqual(await order(), [ids[2], ids[0]]);
    await all.click();
    assert.deepEqual(await order(), ids);
    await page.reload();
    await visible.nth(2).waitFor();
    assert.equal(await all.getAttribute('aria-pressed'), 'true');
    await entrance.click();
    assert.deepEqual(await order(), [ids[2], ids[0]]);
    const [first, second] = await Promise.all([visible.first().boundingBox(), visible.nth(1).boundingBox()]);
    await page.mouse.move(first.x + first.width * 0.34, first.y + first.height * 0.36);
    await page.mouse.down();
    await page.locator('.camera-drag-preview').waitFor();
    await page.mouse.move(second.x + second.width * 0.34, second.y + second.height * 0.36);
    await page.locator('.reorder-target').waitFor();
    await page.mouse.up();
    assert.deepEqual(await order(), [ids[0], ids[2]]);
    await all.click();
    assert.deepEqual(await order(), ids);
    await page.locator('#columns').selectOption('2');
    await menu.click();
    const name = page.locator('#layout-name');
    const saveLayout = page.locator('#save-layout button');
    const layouts = page.locator('#saved-layouts');
    await name.fill('תצוגת כניסה');
    await saveLayout.click();
    await layouts.locator('option[value="תצוגת כניסה"]').waitFor({ state: 'attached' });
    await name.fill('תצוגת כניסה');
    await saveLayout.click();
    assert.match(await name.evaluate(field => field.validationMessage), /כבר קיימת פריסה/);
    await page.locator('#reset-layout').click();
    assert.equal(await page.locator('#columns').inputValue(), 'auto');
    await layouts.selectOption('תצוגת כניסה');
    assert.equal(await page.locator('#columns').inputValue(), '2');
    await page.locator('#delete-layout').click();
    await layouts.locator('option[value="תצוגת כניסה"]').waitFor({ state: 'detached' });
    assert.equal(await name.evaluate(field => field.validity.valid), true);
    await page.locator('#live-volume').focus();
    await page.keyboard.press('Home');
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('camera-hub.layout.v1')).volume === 0);
    await page.locator('#check-service').click();
    await page.locator('#service-status').getByText('לא התקבל מענה מהשירות המקומי').waitFor();
    assert.equal(await page.locator('#save-service-report').isVisible(), false);
    healthy = true;
    await page.locator('#check-service').click();
    await page
      .locator('#service-status')
      .getByText(/go2rtc 1\.2\.3/)
      .waitFor();
    assert.equal(await page.locator('#save-service-report').isVisible(), true);
    await page.keyboard.press('Escape');
    assert.equal(await menu.evaluate(element => element === document.activeElement), true);
    await page.reload();
    await cards.nth(1).waitFor();
    assert.equal(await page.locator('#columns').inputValue(), '2');
    await menu.click();
    assert.equal(await page.locator('#live-volume').inputValue(), '0');
    await page.keyboard.press('Escape');

    const dialog = page.locator('#camera-edit');
    await cards.first().locator('[data-action=edit]').click();
    await dialog.locator('#camera-alias').fill(' Front door ');
    const pendingSave = page.waitForRequest('**/api/cameras/*/presentation');
    await dialog.locator('[type=submit]').click();
    await pendingSave;
    await page.keyboard.press('Escape');
    await cards.nth(1).locator('[data-action=edit]').click();
    await dialog.locator('#camera-alias').fill('Keep this draft');
    assert.equal(await dialog.locator('[type=submit]').isDisabled(), true);
    editorReply.resolve();
    await dialog.locator('[type=submit]:enabled').waitFor();
    assert.equal(await dialog.locator('#camera-alias').inputValue(), 'Keep this draft');
    await dialog.locator('#cancel-camera-edit').click();
    await cards.first().getByRole('button', { name: 'עריכת שם וחדר – Front door' }).waitFor();

    const openAccount = async () => {
      await menu.click();
      await page.locator('#xiaomi-account-open').click();
    };
    const accountDialog = page.locator('#xiaomi-account');
    const pendingAccount = page.waitForRequest('**/api/xiaomi-account');
    await openAccount();
    await pendingAccount;
    await accountDialog.getByRole('button', { name: 'סגור' }).click();
    await openAccount();
    await accountDialog.getByText('חשבונות מוגנים: 1').waitFor();
    accountReply.resolve();
    await accountDialog.getByText('הרשימה אומתה').waitFor();
    await accountDialog.locator('#xiaomi-signin-open').click();
    const signin = accountDialog.locator('#xiaomi-signin');
    await signin.locator('[name=username]').fill('fixture');
    await signin.locator('[name=password]').fill('fixture-value');
    await signin.locator('[type=submit]').click();
    await accountDialog.locator('#xiaomi-captcha').waitFor();
    assert.equal(await signin.count(), 0);
    const verification = accountDialog.locator('#xiaomi-confirm');
    await verification.locator('[name=code]').fill('1234');
    await verification.locator('[type=submit]').click();
    await accountDialog.getByText('הקלידו את קוד האימות ש־Xiaomi שלחה.').waitFor();
    assert.equal(await accountDialog.locator('#xiaomi-captcha').count(), 0);
    assert.equal(await verification.locator('[name=code]').inputValue(), '');
    const cancelled = page.waitForResponse(
      response =>
        new URL(response.url()).pathname === '/api/xiaomi-account/signin' &&
        response.request().postDataJSON().action === 'cancel',
    );
    await page.keyboard.press('Escape');
    await cancelled;
    assert.deepEqual(requests, ['start', 'answer', 'cancel']);
    assert.equal(await accountDialog.isVisible(), false);
    assert.equal(await menu.evaluate(element => element === document.activeElement), true);
    await openAccount();
    await accountDialog.getByText('חשבונות מוגנים: 1').waitFor();
    assert.equal(await verification.count(), 0);
    // The page asks by itself: the frame of the cloud site suppresses confirm().
    const question = accountDialog.getByRole('dialog', { name: 'אישור פעולה' });
    const remove = accountDialog.locator('#xiaomi-account-remove');
    await remove.click();
    await question.getByRole('button', { name: 'ביטול', exact: true }).click();
    assert.equal(requests.length, 3);
    await remove.click();
    await question.getByText('לנתק את חשבון Xiaomi', { exact: false }).waitFor();
    await question.getByRole('button', { name: 'אישור', exact: true }).click();
    await accountDialog.getByText('החשבון השמור נותק.', { exact: false }).waitFor();
    assert.deepEqual(requests, ['start', 'answer', 'cancel', 'DELETE']);
    assert.deepEqual(errors, []);
  } finally {
    editorReply.resolve();
    accountReply.resolve();
    await page.close();
  }
}

module.exports = { exerciseCameraSettings };
