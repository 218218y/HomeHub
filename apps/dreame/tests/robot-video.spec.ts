import { expect, test } from '@playwright/test';
import { device, mockBridge, sites } from './support/dreame-page';
import { enterCode, launcher, mockVideo, videoWindow } from './support/robot-video';

for (const [place, openPage] of Object.entries(sites))
  test(`the main screen opens the video, and the arrows drive while it runs ${place}`, async ({ page }) => {
    const robot = await mockVideo(page);
    const frame = await openPage(page);
    await launcher(frame).click();
    const { dialog, video, picture, view } = videoWindow(frame);
    await enterCode(frame, '1111');
    await expect(video.getByRole('alert')).toContainText('Attempts left: 4.');
    await enterCode(frame);
    await expect(view).toHaveAttribute('data-outdated', 'false');
    // What is drawn is what was sent.
    const colour = await picture.evaluate((canvas: HTMLCanvasElement) => {
      const [red, green, blue] = canvas.getContext('2d')!.getImageData(400, 200, 1, 1).data;
      return { size: [canvas.width, canvas.height], green: green! > red! + 30 && green! > blue! + 10 };
    });
    expect(colour).toEqual({ size: [864, 480], green: true });
    // The map stays beside it, smaller.
    const [large, small] = [await view.boundingBox(), await dialog.locator('.drive-map').boundingBox()];
    expect(large!.width * large!.height).toBeGreaterThan(3 * small!.width * small!.height);

    await expect(dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
    await page.keyboard.down('ArrowLeft');
    await expect(dialog.getByRole('button', { name: 'Turn left' })).toHaveAttribute('data-held', 'true');
    await expect.poll(() => robot.drives.length).toBeGreaterThan(1);
    await page.keyboard.up('ArrowLeft');
    await expect.poll(() => robot.drives.at(-1)).toBe('rest');
    await expect(view).toHaveAttribute('data-outdated', 'false');
    expect(robot.viewers.size).toBe(1);
    expect(robot.sent).toEqual([
      { action: 'video' },
      { action: 'video', code: '1111' },
      { action: 'video', code: '4821' },
    ]);

    // Closing the window ends the video and forgets the code.
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect.poll(() => robot.viewers.size).toBe(0);
    await launcher(frame).click();
    await expect(video.getByLabel('Camera code')).toBeFocused();
    robot.close();
  });

test('the drive window switches between map, video and photos with one code', async ({ page }) => {
  const robot = await mockVideo(page);
  await page.goto('/');
  await page.locator('.dashboard .drive-launcher', { hasText: 'Manual drive' }).click();
  const { dialog, video, view } = videoWindow(page);
  await expect(video).toHaveCount(0);
  const map = await dialog.locator('.drive-map svg').first().elementHandle();
  const button = dialog.getByRole('button', { name: 'Live video' });
  await button.click();
  const noSuction = dialog.getByText('The robot does not vacuum on a drive while the video is open.');
  await expect(noSuction).toBeVisible();
  await enterCode(page);
  await expect(view).toHaveAttribute('data-outdated', 'false');
  await dialog.getByRole('button', { name: 'Camera photos' }).click();
  await expect(noSuction).toHaveCount(0);
  await expect.poll(() => robot.viewers.size).toBe(0);
  await expect(video).toHaveCount(0);
  const photos = () => robot.sent.filter(({ action }) => action === 'open');
  await expect.poll(photos).toEqual([{ action: 'open', code: '4821' }]);
  await button.click();
  await expect(view).toHaveAttribute('data-outdated', 'false');
  await button.click();
  await expect(video).toHaveCount(0);
  // The map is the same one all the time, with its zoom.
  expect(await map!.evaluate(element => element.isConnected)).toBe(true);
  robot.close();
});

test('a video that breaks off comes back by itself, and one taken over elsewhere does not', async ({ page }) => {
  const robot = await mockVideo(page);
  await page.goto('/');
  await launcher(page).click();
  const { video, view } = videoWindow(page);
  await enterCode(page);
  await expect(view).toHaveAttribute('data-outdated', 'false');
  // An old picture is never shown as a new one.
  robot.pause(true);
  await expect(video.getByRole('status')).toHaveText('The picture is late. Connecting again…');
  await expect(view).toHaveAttribute('data-outdated', 'true');
  robot.pause(false);
  await expect(view).toHaveAttribute('data-outdated', 'false');
  robot.drop();
  await expect(view).toHaveAttribute('data-outdated', 'true');
  await expect(view).toHaveAttribute('data-outdated', 'false');
  expect(robot.sent.slice(1)).toEqual(Array(2).fill({ action: 'video', code: '4821' }));
  robot.end('replaced');
  await expect(video.getByRole('alert')).toContainText('opened in another page');
  await page.waitForTimeout(1500);
  expect(robot.sent).toHaveLength(3);
  await video.getByRole('button', { name: 'Retry' }).click();
  await expect(view).toHaveAttribute('data-outdated', 'false');
  robot.close();
});

test('the key is asked for once, and a wrong one is not kept', async ({ page }) => {
  const robot = await mockVideo(page, { key: '' });
  await page.goto('/');
  await launcher(page).click();
  const { video, view } = videoWindow(page);
  const field = video.getByLabel('Video key');
  const save = video.getByRole('button', { name: 'Save the key' });
  await field.fill('without-colon');
  await expect(save).toBeDisabled();
  await field.fill('1:other');
  await save.click();
  await expect(video.getByRole('alert')).toContainText('did not accept the key');
  await field.fill(' 1:abc ');
  await save.click();
  await enterCode(page);
  await expect(view).toHaveAttribute('data-outdated', 'false');
  robot.close();
});

test('the video can be watched while the robot cleans, and a robot without it offers none', async ({ page }) => {
  const robot = await mockVideo(page, { snapshot: { phase: 'cleaning' } });
  await page.goto('/');
  await launcher(page).click();
  await enterCode(page);
  await expect(videoWindow(page).view).toHaveAttribute('data-outdated', 'false');
  expect(robot.drives).toEqual([]);
  robot.close();
  await mockBridge(page, { phase: 'idle', device: { ...device, camera: true } });
  await page.goto('/');
  await expect(page.locator('.dashboard .drive-launcher')).toHaveCount(1);
});
