import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { runtime } from './paths.mjs';

const exec = promisify(execFile);
const ends = ['.replace-new', '.replace-old'];
const attributes = path => fs.lstat(path).catch(error => {
  if (error.code !== 'ENOENT') throw error;
});

function perform(action, destination, parameter) {
  return exec(join(runtime, 'HomeHub-Job.exe'), [action, destination, parameter], { windowsHide: true, timeout: 30000 });
}

export function replaceDirectory(destination, prepared) {
  return perform('--replace-directory', destination, prepared);
}

export async function recoverDirectory(destination, verify) {
  const pending = destination + ends[0];
  const [next, previous] = await Promise.all(ends.map(suffix => attributes(destination + suffix)));
  if (!next && !previous) return;
  const current = await attributes(destination);
  const verified = !current && next && await verify(pending).catch(() => false);
  await perform('--recover-directory', destination, verified ? 'verified' : 'previous');
}
