import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { install, exists } from './paths.mjs';
import { trustedRelease as release } from './release-trust.mjs';

export async function switcherRuntime(directory, expected) {
  const root = join(install, 'tools', 'switcher');
  const live = join(root, 'current');
  const installed = await release(live, 'switcher').catch(() => null);
  if (installed && JSON.stringify(installed) === JSON.stringify(expected)) return live;

  await fs.mkdir(root, { recursive: true });
  const suffix = crypto.randomUUID();
  const stage = join(root, '.stage-' + suffix);
  const retired = join(root, '.retired-' + suffix);
  let displaced = false;
  try {
    await fs.cp(directory, stage, { recursive: true, errorOnExist: true, force: false });
    const verified = await release(stage, 'switcher');
    if (JSON.stringify(verified) !== JSON.stringify(expected)) throw new Error('Switcher runtime verification failed');
    if (await exists(live)) {
      if (!(await fs.lstat(live)).isDirectory()) throw new Error('Switcher runtime path is invalid');
      await fs.rename(live, retired);
      displaced = true;
    }
    try { await fs.rename(stage, live); }
    catch (error) {
      if (displaced) await fs.rename(retired, live);
      throw error;
    }
    if (displaced) await fs.rm(retired, { recursive: true, force: true }).catch(() => {});
    return live;
  } finally {
    await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}
