import type { Locator } from '@playwright/test';

/**
 * Where an element is, once the page finished laying out the last change. A tool that opens resizes the map:
 * the browser reports the new size in the next frame, and the map is drawn at that size in the same one.
 * Waiting for two frames is therefore enough on a computer of any speed, and a fixed pause is not.
 */
export async function settledBox(target: Locator) {
  await target.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const box = await target.boundingBox();
  if (!box) throw new Error('the element is not on the page');
  return box;
}
