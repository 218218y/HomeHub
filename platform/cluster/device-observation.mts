import { execFile } from 'node:child_process';
import { isIPv4 } from 'node:net';
import { promisify } from 'node:util';
import { document } from './definition-contract.mts';

const exec = promisify(execFile);

export function observationAddress(value: string) {
  if (!isIPv4(value)) throw new Error('Select a private IPv4 address');
  const [first, second] = value.split('.').map(Number);
  if (
    first === 10 ||
    (first === 192 && second === 168) ||
    (first === 172 && second !== undefined && second >= 16 && second <= 31) ||
    (first === 169 && second === 254)
  )
    return value;
  throw new Error('Select a private IPv4 address');
}

export async function observeDevice(executable: string, vendorRef: string, address: string) {
  const output = await exec(executable, ['--homehub-observe', vendorRef, observationAddress(address)], {
    windowsHide: true,
    timeout: 12000,
    maxBuffer: 32768,
    encoding: 'utf8',
  }).catch(() => {
    throw new Error('The component could not verify the device identity and readback');
  });
  const { vendorRef: observed, capabilities } = document(JSON.parse(output.stdout), ['vendorRef', 'capabilities']);
  if (
    observed !== vendorRef ||
    !Array.isArray(capabilities) ||
    capabilities.length > 200 ||
    !capabilities.every(
      (name: unknown): name is string => typeof name === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(name),
    )
  ) {
    throw new Error('Invalid device observation');
  }
  return [...new Set(capabilities)].sort();
}
