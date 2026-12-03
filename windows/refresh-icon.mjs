// Install the pinned Playwright dependency and its Chromium with
// apps/dreame/node_modules/.bin/playwright install chromium
import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from '../apps/dreame/node_modules/playwright/index.mjs';

const source = await readFile(new URL('../shared/ui/favicon.svg', import.meta.url), 'utf8');
const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  await page.setContent(source);
  const icon = page.locator('svg');
  const directory = Buffer.alloc(6 + 16 * sizes.length);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(sizes.length, 4);
  const frames = [];
  let offset = directory.length;
  for (const [index, size] of sizes.entries()) {
    await icon.evaluate((element, size) => {
      element.setAttribute('width', size);
      element.setAttribute('height', size);
    }, size);
    const frame = await icon.screenshot({ omitBackground: true });
    const entry = 6 + 16 * index;
    directory[entry] = directory[entry + 1] = size % 256;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(frame.byteLength, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    frames.push(frame);
    offset += frame.byteLength;
  }
  await writeFile(new URL('./HomeHub.ico', import.meta.url), Buffer.concat([directory, ...frames]));
} finally {
  await browser.close();
}
