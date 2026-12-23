import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { runtime } from './paths.mjs';

interface LockFailure {
  message: string;
  code: string;
}

// The native helper owns the Windows mutex and releases it when its input closes,
// including when this process ends unexpectedly.
export async function withNativeLock<T>(
  option: '--backup-lock' | '--platform-lock',
  failures: { busy: LockFailure; unavailable: LockFailure },
  run: () => Promise<T>,
): Promise<T> {
  const lock = spawn(join(runtime, 'HomeHub-Job.exe'), [option], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  lock.stdin.on('error', () => {});
  const closed = once(lock, 'close');
  try {
    await Promise.race([
      once(lock.stdout, 'data').then(([output]) => {
        if (output.toString('ascii').trim() !== 'ready') throw new Error('The native lock did not initialize.');
      }),
      closed.then(([code]) => {
        const { message, code: reason } = code === 3 ? failures.busy : failures.unavailable;
        throw Object.assign(new Error(message), { code: reason, expose: true });
      }),
    ]);
    return await run();
  } finally {
    lock.stdin.end();
    await closed.catch(() => {});
  }
}
