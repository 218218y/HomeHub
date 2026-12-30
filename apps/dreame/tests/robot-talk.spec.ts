import { expect, test } from '@playwright/test';
import type { Frame, Page } from '@playwright/test';
import { sites } from './support/dreame-page';
import { enterCode, launcher, mockVideo, videoWindow } from './support/robot-video';

// A microphone that gives a tone, and no question about it.
test.use({
  launchOptions: {
    executablePath: process.env.DREAME_TEST_BROWSER || undefined,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  },
});

/** Counts the parts of sound that the page plays, and those that are not silent. */
const listenToThePage = (page: Page) =>
  page.addInitScript(() => {
    const played = { parts: 0, loud: 0 };
    Object.assign(window, { played });
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (this: AudioBufferSourceNode, ...times) {
      played.parts++;
      if (this.buffer?.getChannelData(0).some(value => Math.abs(value) > 0.01)) played.loud++;
      return start.apply(this, times);
    };
  });
const played = (page: Page | Frame) =>
  page.evaluate(() => (window as unknown as { played: { parts: number; loud: number } }).played);

function controls(page: Page | Frame) {
  const { video } = videoWindow(page);
  return {
    video,
    sound: video.getByRole('button', { name: 'Sound' }),
    talk: video.getByRole('button', { name: /^(Talk|Stop talking)$/ }),
    status: video.locator('.robot-video-sound > p'),
  };
}

for (const [place, openPage] of Object.entries(sites))
  test(`the person hears the room and talks into it ${place}`, async ({ page }) => {
    await listenToThePage(page);
    const robot = await mockVideo(page, { sound: true });
    const frame = await openPage(page);
    await launcher(frame).click();
    await enterCode(frame);
    const { sound, talk, status } = controls(frame);
    // Silent until it is asked for.
    await expect(sound).toBeEnabled();
    await expect(sound).toHaveAttribute('aria-pressed', 'false');
    expect(await played(frame)).toEqual({ parts: 0, loud: 0 });
    await sound.click();
    await expect.poll(async () => (await played(frame)).loud).toBeGreaterThan(3);
    // The arrows still drive.
    await expect(videoWindow(frame).dialog.getByRole('group', { name: 'Manual drive' })).toBeFocused();
    await sound.click();
    const before = (await played(frame)).parts;
    await page.waitForTimeout(400);
    expect((await played(frame)).parts).toBe(before);

    await talk.click();
    await expect(status).toHaveText('You can talk now');
    await expect(talk).toHaveText('Stop talking');
    // Whole frames of 40 milliseconds, and not only silence.
    await expect.poll(() => robot.heard.length).toBeGreaterThan(8);
    expect(robot.heard.every(part => part.length >= 1280 && part.length % 640 === 0)).toBe(true);
    expect(robot.heard.some(part => new Set(part).size > 20)).toBe(true);
    // The room is heard during the conversation.
    await expect(sound).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(async () => (await played(frame)).parts).toBeGreaterThan(before + 3);

    await talk.click();
    await expect(status).toHaveCount(0);
    await expect(sound).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(() => robot.sent.at(-1)).toEqual({ action: 'talkEnd', session: 'video-1' });
    const heard = robot.heard.length;
    await page.waitForTimeout(400);
    expect(robot.heard.length).toBe(heard);
    robot.close();
  });

test('a conversation ends with its video, and says why it did not open', async ({ page }) => {
  const robot = await mockVideo(page, { sound: true });
  await page.goto('/');
  await launcher(page).click();
  await enterCode(page);
  const { video, talk, status } = controls(page);
  robot.refuse('talkUnverified');
  await talk.click();
  await expect(status).toContainText('internet filter');
  await expect(talk).toHaveText('Talk');
  robot.refuse();
  await talk.click();
  await expect(status).toHaveText('You can talk now');
  // The robot leaves in the middle.
  robot.leave();
  await expect(video.getByRole('alert')).toHaveText('The conversation broke off. Try again.');
  await expect(talk).toHaveText('Talk');
  const ends = () => robot.sent.filter(({ action }) => action === 'talkEnd').length;
  await expect.poll(ends).toBeGreaterThan(0);
  await expect(videoWindow(page).view).toHaveAttribute('data-outdated', 'false');
  robot.close();
});

test('a robot that sends no sound offers none, and the video goes on', async ({ page }) => {
  const robot = await mockVideo(page);
  await page.goto('/');
  await launcher(page).click();
  await enterCode(page);
  const { sound, talk } = controls(page);
  await expect(talk).toBeEnabled();
  await expect(sound).toBeDisabled();
  robot.close();
});
