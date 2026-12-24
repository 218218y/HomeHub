import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { networkInterfaces } from 'node:os';
import type { NetworkInterfaceInfo } from 'node:os';
import { currentListeners, dataDirectory, saveGatewayListener } from './gateway-config.mts';
import { hasCode } from './error-code.mts';
import type { Listener } from './gateway-config.mts';
import { defaultCloudConfig, readCloudConfig } from './build-cloud-web.mts';

type CloudLanOptions = {
  configPath: string;
  directory: string;
  address?: string | undefined;
  subnet?: string | undefined;
  thisPC?: boolean;
  acme?: boolean;
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
};
// Sets only the "local" listener of gateways.json; a "remote" (Tailscale) listener is kept.
export async function configureCloudLan({
  configPath,
  directory,
  address,
  subnet,
  thisPC = false,
  acme = false,
  interfaces = networkInterfaces(),
}: CloudLanOptions) {
  const { cloudOrigin, gateways } = await readCloudConfig(configPath);
  if (!gateways.local) throw new Error('The cloud configuration has no "local" gateway');
  const gateway = new URL(gateways.local);
  if (thisPC) {
    address = '127.0.0.1';
    subnet = '127.0.0.1/32';
  }
  const value = {
    enabled: true,
    address,
    hostname: gateway.hostname,
    port: Number(gateway.port),
    subnets: [subnet],
    cloudOrigin,
    ...(thisPC && { scope: 'this-pc' }),
    ...(acme && { tlsSource: 'acme' }),
  };
  return saveGatewayListener({ directory, id: 'local', value, interfaces });
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    const acme = args[0] === '--acme';
    if (acme) args.shift();
    const configPath = await defaultCloudConfig();
    const directory = dataDirectory();
    if (!acme && args.length === 1 && args[0] === '--describe') {
      // The cloud configuration, and where this computer's listeners answer (none on a client computer).
      const found = await currentListeners(directory).catch((error): { listeners: Record<string, Listener> } => {
        if (hasCode(error, 'ENOENT')) return { listeners: {} };
        throw error;
      });
      const listeners = Object.fromEntries(
        Object.entries(found.listeners).map(([id, value]) => [
          id,
          { address: value.address, hostname: value.hostname, port: value.port, scope: value.scope ?? 'lan' },
        ]),
      );
      console.log(JSON.stringify({ ...(await readCloudConfig(configPath)), listeners }));
      process.exit(0);
    }
    const thisPC = args.length === 1 && args[0] === '--this-pc';
    const [address, subnet] = args;
    if (!thisPC && (!address || !subnet || args.length !== 2))
      throw new Error(
        'Usage: scripts\\Configure-CloudLan.bat [--acme] --this-pc OR [--acme] <local IPv4> <private CIDR>',
      );
    const result = await configureCloudLan({ configPath, directory, address, subnet, thisPC, acme });
    console.log(JSON.stringify(result, null, 2));
    console.log(
      'Local listener saved in gateways.json; any remote listener is unchanged. Check Manage.cmd lan-status, DNS, certificate trust and firewall before use.',
    );
  } catch (error) {
    console.error('LAN configuration failed: ' + (error instanceof Error ? error.message : error));
    process.exitCode = 1;
  }
}
