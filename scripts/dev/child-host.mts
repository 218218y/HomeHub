import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { hasCode } from '../error-code.mts';
import { root } from './config.mts';
import { sandboxDirectory } from './control.mts';

const exec = promisify(execFile);
const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
let pending: Promise<string> | undefined;

export function windowsChildHost() {
  return (pending ??= prepare().catch(error => {
    pending = undefined;
    throw error;
  }));
}

async function prepare() {
  const compiler = join(process.env.SystemRoot ?? 'C:/Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const sources = ['windows/WindowsProcess.cs', 'scripts/dev/ChildHost.cs'].map(path => join(root, path));
  const revision = digest(
    JSON.stringify(await Promise.all([compiler, ...sources].map(async path => digest(await readFile(path))))),
  );
  const directory = await sandboxDirectory('child-host-' + revision.slice(0, 24));
  const executable = join(directory, 'HomeHub-DevChild.exe');
  const receipt = join(directory, 'sha256');
  try {
    for (const file of [executable, receipt]) {
      const stat = await lstat(file);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid DEV child host cache file.');
    }
    if ((await readFile(receipt, 'utf8')).trim() === digest(await readFile(executable))) return executable;
    throw new Error('DEV child host cache failed its integrity check.');
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
  const temporary = join(directory, randomUUID());
  try {
    await exec(
      compiler,
      [
        '/nologo',
        '/warnaserror',
        '/optimize+',
        '/target:exe',
        '/platform:x64',
        '/codepage:65001',
        '/out:' + temporary + '.exe',
        ...sources,
      ],
      { windowsHide: true, timeout: 20000 },
    );
    await writeFile(temporary + '.sha256', digest(await readFile(temporary + '.exe')) + '\n', { flag: 'wx' });
    await rename(temporary + '.exe', executable);
    await rename(temporary + '.sha256', receipt);
  } finally {
    await Promise.all(['.exe', '.sha256'].map(extension => unlink(temporary + extension).catch(() => {})));
  }
  return executable;
}
