import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { networkInterfaces } from 'node:os';
import { saveGatewayConfiguration } from './gateway-config.mjs';
import { defaultCloudConfig, readCloudConfig } from './build-cloud-web.mjs';

export async function configureCloudLan({ configPath, directory, address, subnet, thisPC = false, acme = false, interfaces = networkInterfaces() }) {
  const { cloudOrigin, gatewayOrigin } = await readCloudConfig(configPath);
  const gateway = new URL(gatewayOrigin);
  if (thisPC) { address = '127.0.0.1'; subnet = '127.0.0.1/32'; }
  const value = { enabled: true, address, hostname: gateway.hostname, port: Number(gateway.port), subnets: [subnet], cloudOrigin, ...(thisPC && { scope: 'this-pc' }), ...(acme && { tlsSource: 'acme' }) };
  return saveGatewayConfiguration({ directory, value, interfaces });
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
