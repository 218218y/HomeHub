import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { validateCameraSnapshot as validateAddresses } from './camera-data-contract.mts';
import type { CameraSource } from './camera-data-contract.mts';

const run = promisify(execFile);

export async function validateCameraSnapshot(
  directory: string,
  executable = join(import.meta.dirname, 'camera-config.exe'),
): Promise<void> {
  // A sealed Platform helper validates snapshots even when the installed Camera release is older or stopped.
  const inventory = await run(executable, [join(directory, 'go2rtc.yaml')], {
    windowsHide: true,
    timeout: 10000,
    maxBuffer: 4 * 1024 * 1024,
  })
    .then(({ stdout }) => JSON.parse(stdout) as Record<string, CameraSource>)
    .catch(() => {
      throw new SyntaxError('Could not validate the go2rtc snapshot configuration');
    });
  await validateAddresses(directory, new Map(Object.entries(inventory)));
}
