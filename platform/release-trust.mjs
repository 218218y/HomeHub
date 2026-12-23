// @ts-check
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { release } from './integrity.mjs';
import { data, runtime } from './paths.mjs';

const exec = promisify(execFile);

/** @param {string} path */
async function present(path) {
  return fs.lstat(path).then(
    () => true,
    error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
}

/**
 * @param {string} manifest
 * @param {string} digest
 */
async function verifyPublisher(manifest, digest) {
  const indicators = [join(data, 'release-production'), join(data, 'release-publisher.sha256'), manifest + '.p7s'];
  if (!(await Promise.all(indicators.map(present))).some(Boolean)) return;
  try {
    await exec(join(runtime, 'HomeHub-Job.exe'), ['--verify-release', manifest, digest], {
      windowsHide: true,
      timeout: 10000,
    });
  } catch {
    throw Object.assign(new Error('The package failed HomeHub publisher verification.'), {
      code: 'RELEASE_TRUST_FAILED',
      expose: true,
    });
  }
}

/** @type {(directory: string, id: string) => ReturnType<typeof release>} */
export const trustedRelease = (directory, id) => release(directory, id, verifyPublisher);
