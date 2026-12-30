import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { Snapshot } from '../packages/api-contracts';
import { device, mockBridge, sites } from './support/dreame-page';

const withCamera = { ...device, camera: true };
const picture = {
  contentType: 'image/svg+xml',
  body: '<svg xmlns="http://www.w3.org/2000/svg" width="864" height="480"><rect width="864" height="480" fill="#789"/></svg>',
};

/** The camera service of a robot whose code is 4821. Photos wait for `release` when `hold` is set. */
async function mockCamera(page: Page, options: { hold?: boolean; snapshot?: Partial<Snapshot> } = {}) {
  await mockBridge(page, { phase: 'idle', device: withCamera, ...options.snapshot });
  const sent: { action: string; code?: string; session?: string }[] = [];
  const waiting: (() => void)[] = [];
  let taken = 0;
  await page.route('**/api/v1/camera', async route => {
    const request = route.request().postDataJSON();
    sent.push(request);
    if (request.action === 'photo') {
      if (options.hold) await new Promise<void>(resolve => waiting.push(resolve));
      return route.fulfill({ json: { id: `photo-${++taken}`, takenAt: Date.now() } });
    }
    return route.fulfill({
      json: !request.code
        ? { state: 'codeNeeded' }
        : request.code === '4821'
          ? { state: 'open', session: 'opened' }
          : { state: 'codeRefused', triesLeft: 4 },
    });
  });
  await page.route('**/api/v1/camera/photos/*', route => route.fulfill(picture));
  await page.route('**/api/v1/drive', route => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { available: true, reverseAvailable: true, stopUncertain: false } });
    const { action } = route.request().postDataJSON();
    return route.fulfill({
      json:
        action === 'arm' ? { lease: 'lease' } : action === 'stop' ? { state: 'stopAcknowledged' } : { accepted: true },
    });
  });
  const photos = () => sent.filter(request => request.action === 'photo').length;
  return { sent, photos, release: () => waiting.shift()?.() };
}

async function openCamera(page: Page, code?: string) {
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  await dialog.getByRole('button', { name: 'Camera photos' }).click();
  const camera = dialog.getByRole('region', { name: 'Camera photos' });
  if (code) {
    await camera.getByLabel('Camera code').fill(code);
    await camera.getByRole('button', { name: 'Open the camera' }).click();
  }
  return { dialog, camera };
}

test('the camera asks for its code, sends each code once and shows a photo', async ({ page }) => {
  const { sent } = await mockCamera(page);
  await page.goto('/');
  const { dialog, camera } = await openCamera(page, '1111');
  await expect(camera.getByRole('alert')).toHaveText(
    'Wrong code. A few wrong attempts lock the camera. Attempts left: 4.',
  );
  await expect(camera.getByLabel('Camera code')).toHaveValue('');
  await camera.getByLabel('Camera code').fill('48a2');
  await expect(camera.getByLabel('Camera code')).toHaveValue('482');
  await expect(camera.getByRole('button', { name: 'Open the camera' })).toBeDisabled();
  await camera.getByLabel('Camera code').fill('4821');
  await camera.getByLabel('Camera code').press('Enter');
  const photo = camera.getByRole('img', { name: 'Photo from the robot camera' });
  await expect.poll(() => photo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(864);
  // The arrows drive again without another click.
  await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
  expect(sent).toEqual([
    { action: 'open' },
    { action: 'open', code: '1111' },
    { action: 'open', code: '4821' },
    { action: 'photo', session: 'opened' },
  ]);
  await camera.getByRole('button', { name: 'Take photo' }).click();
  await expect(photo).toHaveAttribute('src', /photo-2$|photo-2\?/);
  // Closing the window forgets the opened camera.
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await openCamera(page);
  await expect(camera.getByLabel('Camera code')).toBeFocused();
});

test('watching takes one photo after another and waits while the robot is driven', async ({ page }) => {
  const { photos, release } = await mockCamera(page, { hold: true });
  await page.goto('/');
  const { dialog, camera } = await openCamera(page, '4821');
  await expect.poll(photos).toBe(1);
  const watch = camera.getByRole('button', { name: 'Keep watching' });
  await watch.click();
  expect(photos()).toBe(1);
  release();
  await expect.poll(photos).toBe(2);
  await page.keyboard.down('ArrowLeft');
  await expect(dialog.getByRole('button', { name: 'Turn left' })).toHaveAttribute('data-held', 'true');
  release();
  await expect(camera.getByRole('img')).toHaveAttribute('src', /photo-2/);
  await expect(camera.locator('.robot-camera-view')).toHaveAttribute('data-outdated', 'true');
  await expect(camera.getByRole('status')).toHaveText('The next photo is taken when the robot stands still');
  await page.waitForTimeout(300);
  expect(photos()).toBe(2);
  await page.keyboard.up('ArrowLeft');
  await expect.poll(photos).toBe(3);
  await watch.click();
  release();
  await expect(camera.getByRole('img')).toHaveAttribute('src', /photo-3/);
  await expect(camera.locator('.robot-camera-view')).toHaveAttribute('data-outdated', 'false');
  await page.waitForTimeout(300);
  expect(photos()).toBe(3);
});

test('a camera that the robot closed opens again with the same code, and the window forgets it', async ({ page }) => {
  const { sent } = await mockCamera(page);
  let refusals = 0;
  await page.route('**/api/v1/camera', route =>
    route.request().postDataJSON().action === 'photo' && refusals-- > 0
      ? route.fulfill({ status: 422, json: { reason: 'photoRefused' } })
      : route.fallback(),
  );
  await page.goto('/');
  const { dialog, camera } = await openCamera(page, '4821');
  const photo = camera.getByRole('img');
  await expect(photo).toHaveAttribute('src', /photo-1/);
  sent.length = 0;
  refusals = 1;
  await camera.getByRole('button', { name: 'Take photo' }).click();
  await expect(photo).toHaveAttribute('src', /photo-2/);
  await expect(camera.getByRole('alert')).toHaveCount(0);
  expect(sent).toEqual([
    { action: 'open', code: '4821' },
    { action: 'photo', session: 'opened' },
  ]);
  // A robot that refuses for another reason is asked twice, not without end.
  refusals = 2;
  await camera.getByRole('button', { name: 'Take photo' }).click();
  await expect(camera.getByRole('alert')).toContainText('did not accept the photo request');
  expect(refusals).toBe(0);
  sent.length = 0;
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await openCamera(page);
  await expect(camera.getByLabel('Camera code')).toBeVisible();
  expect(sent).toEqual([{ action: 'open' }]);
});

test('a camera that closed asks for the code again, and a locked one does not', async ({ page }) => {
  await mockCamera(page);
  let answer: object = { status: 409, json: { reason: 'cameraClosed' } };
  await page.route('**/api/v1/camera', route =>
    route.request().postDataJSON().action === 'photo' ? route.fulfill(answer) : route.fallback(),
  );
  await page.goto('/');
  const { camera } = await openCamera(page, '4821');
  await expect(camera.getByRole('alert')).toHaveText('The camera was closed. Enter the code again.');
  await page.route('**/api/v1/camera', route => route.fulfill({ json: { state: 'locked' } }));
  answer = {};
  await camera.getByLabel('Camera code').fill('4821');
  await camera.getByRole('button', { name: 'Open the camera' }).click();
  await expect(camera.getByRole('alert')).toContainText('The camera is locked');
  await expect(camera.getByLabel('Camera code')).toHaveCount(0);
});

test('a robot without this camera offers neither the camera nor its album', async ({ page }) => {
  await mockCamera(page, { snapshot: { device } });
  await page.route('**/api/v1/obstacles', route => route.fulfill({ json: [] }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Manual drive', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manual drive' });
  await expect(dialog.getByRole('button', { name: 'Send to point' }).or(dialog.locator('.drive-map'))).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Camera photos' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Photos', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Obstacle photos' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Photos taken' })).toHaveCount(0);
});

for (const [place, openPage] of Object.entries(sites))
  test(`the album shows photos taken in a row as one ${place}`, async ({ page }) => {
    await mockCamera(page);
    await page.route('**/api/v1/obstacles', route => route.fulfill({ json: [] }));
    const at = (time: string) => Date.parse(`2026-12-30T${time}+02:00`);
    await page.route('**/api/v1/camera/photos', route =>
      route.fulfill({
        json: {
          photos: [
            { id: 'c', takenAt: at('10:00:14') },
            { id: 'b', takenAt: at('10:00:07') },
            { id: 'a', takenAt: at('10:00:00') },
            { id: 'before', takenAt: at('08:30:00') },
          ],
          storage: { used: 1024 * 1024 * 3, total: 1024 * 1024 * 200 },
        },
      }),
    );
    const frame = await openPage(page);
    await frame.getByRole('button', { name: 'Photos', exact: true }).click();
    const album = frame.getByRole('region', { name: 'Photos taken' });
    await expect(album.locator('.photo-grid button')).toHaveCount(2);
    await expect(album.locator('.photo-storage')).toHaveText('Storage in the Dreame account: 3.0 of 200.0 MB');
    await album.getByRole('button', { name: '3 photos in a row' }).click();
    const viewer = frame.getByRole('dialog', { name: 'Photo from the robot camera' });
    await expect(viewer.getByRole('status')).toHaveText(/10:00:14 · 3\/3$/);
    await expect(viewer.getByRole('button', { name: 'Next' })).toBeDisabled();
    await viewer.getByRole('button', { name: 'Previous' }).click();
    await viewer.getByRole('button', { name: 'Previous' }).click();
    await expect(viewer.getByRole('status')).toHaveText(/10:00:00 · 1\/3$/);
    await expect(viewer.getByRole('img')).toHaveAttribute('src', /photos\/a/);
    await expect(viewer.getByRole('button', { name: 'Previous' })).toBeDisabled();
  });
