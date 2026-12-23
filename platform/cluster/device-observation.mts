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

async function inspect(
  executable: string,
  command: '--homehub-observe' | '--homehub-power-preflight',
  vendorRef: string,
  address: string,
) {
  const output = await exec(executable, [command, vendorRef, observationAddress(address)], {
    windowsHide: true,
    timeout: 12000,
    maxBuffer: 32768,
    encoding: 'utf8',
  }).catch(() => {
    throw new Error('The component could not verify the device identity and readback');
  });
  return JSON.parse(output.stdout) as unknown;
}

export async function observeDevice(executable: string, vendorRef: string, address: string) {
  const { vendorRef: observed, capabilities } = document(
    await inspect(executable, '--homehub-observe', vendorRef, address),
    ['vendorRef', 'capabilities'],
  );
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

export async function inspectLightingPower(executable: string, vendorRef: string, address: string) {
  const { vendorRef: observed, mainPower } = document(
    await inspect(executable, '--homehub-power-preflight', vendorRef, address),
    ['vendorRef', 'mainPower'],
  );
  if (observed !== vendorRef || typeof mainPower !== 'boolean') throw new Error('Invalid Lighting power preflight');
  return mainPower;
}
