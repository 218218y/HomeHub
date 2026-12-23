// @ts-check
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { runtime } from './paths.mjs';

const exec = promisify(execFile);
const ends = /** @type {const} */ (['.replace-new', '.replace-old']);
/** @param {string} path */
const attributes = path =>
  fs.lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });

/** @param {string} action @param {string} destination @param {string} parameter */
function perform(action, destination, parameter) {
  return exec(join(runtime, 'HomeHub-Job.exe'), [action, destination, parameter], {
    windowsHide: true,
    timeout: 30000,
  });
}

/** @param {string} destination @param {string} prepared */
export function replaceDirectory(destination, prepared) {
  return perform('--replace-directory', destination, prepared);
}

/** @param {string} destination @param {(path: string) => Promise<boolean>} verify */
export async function recoverDirectory(destination, verify) {
  const pending = destination + ends[0];
  const [next, previous] = await Promise.all([attributes(destination + ends[0]), attributes(destination + ends[1])]);
  if (!next && !previous) return;
  const current = await attributes(destination);
  const verified = !current && next && (await verify(pending).catch(() => false));
  await perform('--recover-directory', destination, verified ? 'verified' : 'previous');
}
