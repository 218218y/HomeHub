import { readFile, lstat, copyFile, constants } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { networkInterfaces } from 'node:os';
import { randomUUID } from 'node:crypto';
import { gatewaySettings, gatewayTls } from '../platform/gateway-access.mjs';
import { writeAtomicJson } from '../shared/node/atomic-json.mjs';
import { defaultCloudConfig, readCloudConfig } from './build-cloud-web.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
export async function configureCloudLan({ configPath, directory, address, subnet, thisPC = false, acme = false, interfaces = networkInterfaces() }) {
  const { cloudOrigin, gatewayOrigin } = await readCloudConfig(configPath);
  const gateway = new URL(gatewayOrigin);
  if (thisPC) { address = '127.0.0.1'; subnet = '127.0.0.1/32'; }
  const value = { enabled: true, address, hostname: gateway.hostname, port: Number(gateway.port), subnets: [subnet], cloudOrigin, ...(thisPC && { scope: 'this-pc' }), ...(acme && { tlsSource: 'acme' }) };
  const registry = JSON.parse(await readFile(join(root, 'config/apps.json'), 'utf8'));
  const settings = gatewaySettings(value, Object.values(registry.ports));
  if (!settings.accepts(address)) throw new Error('The gateway address must belong to the permitted subnet');
  if (!thisPC && !Object.values(interfaces).flat().some(info => info?.address === address && !info.internal)) throw new Error('The IPv4 address is not assigned to this computer');
  if (!(await lstat(directory)).isDirectory()) throw new Error('Install HomeHub and use its existing data directory');
  const tls = await gatewayTls(directory, settings.hostname, settings.tlsSource);
  const path = join(directory, 'lan.json');
  let backup;
  const existing = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (existing) {
    if (!existing.isFile()) throw new Error('Unsafe existing lan.json');
    const current = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
    if (JSON.stringify(current) === JSON.stringify(value)) return { path, origin: settings.origin, expiresAt: tls.expiresAt };
    backup = join(directory, 'lan-before-cloud-' + randomUUID() + '.json');
    await copyFile(path, backup, constants.COPYFILE_EXCL);
  }
  await writeAtomicJson(path, value, 2, '\n');
  return { path, backup, origin: settings.origin, expiresAt: tls.expiresAt };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    const acme = args[0] === '--acme';
    if (acme) args.shift();
    const configPath = await defaultCloudConfig();
    if (!acme && args.length === 1 && args[0] === '--describe') {
      console.log(JSON.stringify(await readCloudConfig(configPath)));
      process.exit(0);
    }
    const thisPC = args.length === 1 && args[0] === '--this-pc';
    const [address, subnet] = args;
    if (!thisPC && (!address || !subnet || args.length !== 2)) throw new Error('Usage: Configure-CloudLan.bat [--acme] --this-pc OR [--acme] <local IPv4> <private CIDR>');
    const directory = resolve(process.env.HOMEHUB_DATA || join(process.env.LOCALAPPDATA, 'HomeHub'));
    const result = await configureCloudLan({ configPath, directory, address, subnet, thisPC, acme });
    console.log(JSON.stringify(result, null, 2));
    console.log('Configuration saved. Check Manage.cmd lan-status, DNS, certificate trust and firewall before use.');
  } catch (error) { console.error('LAN configuration failed: ' + error.message); process.exitCode = 1; }
}
