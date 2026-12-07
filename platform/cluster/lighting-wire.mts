import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isUuid } from './control-plane.mts';
import { observationAddress } from './device-observation.mts';

const exec = promisify(execFile);
const outcomes = ['notClaimed', 'notAuthorized', 'verified', 'uncertain'] as const;
type Outcome = typeof outcomes[number];
type Credentials = { origin: string; home: string; node: string; publishableKey: string; accessToken: string };

export async function executeLightingWire(executable: string, credentials: Credentials,
  device: string, vendorRef: string, address: string, signal: AbortSignal) {
  if (!isUuid(device) || !/^0x[a-f0-9]{1,32}$/.test(vendorRef)) throw new Error('Invalid Lighting execution identity');
  const run = exec(executable, ['--homehub-power-dispatch', device, vendorRef, observationAddress(address)], {
    windowsHide: true, timeout: 25_000, maxBuffer: 4096, encoding: 'utf8', signal,
  });
  run.child.stdin?.on('error', () => {});
  run.child.stdin?.end(JSON.stringify(credentials));
  const result = await run.catch(() => { throw new Error('Lighting execution was unavailable'); });
  const receipt = result.stdout.trim();
  if (!outcomes.includes(receipt as Outcome)) throw new Error('Invalid Lighting execution result');
  return receipt as Outcome;
}
