// @ts-check
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { install } from './paths.mjs';
import { trustedRelease as release } from './release-trust.mjs';
import { recoverDirectory, replaceDirectory } from './directory-replacement.mjs';

/**
 * @param {string} directory
 * @param {unknown} expected
 */
export async function switcherRuntime(directory, expected) {
  const root = join(install, 'tools', 'switcher');
  const live = join(root, 'current');
  const matches = async (/** @type {string} */ path) =>
    JSON.stringify(await release(path, 'switcher')) === JSON.stringify(expected);
  await recoverDirectory(live, matches);
  const installed = await release(live, 'switcher').catch(() => null);
  if (installed && JSON.stringify(installed) === JSON.stringify(expected)) return live;

  await fs.mkdir(root, { recursive: true });
  const suffix = crypto.randomUUID().replaceAll('-', '');
  const stage = join(root, '.stage-' + suffix);
  try {
    await fs.cp(directory, stage, { recursive: true, errorOnExist: true, force: false });
    if (!(await matches(stage))) throw new Error('Switcher runtime verification failed');
    await replaceDirectory(live, stage);
    return live;
  } finally {
    await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}
