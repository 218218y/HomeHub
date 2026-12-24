import type { NetworkInterfaceInfo } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dataDirectory, saveGatewayListener } from './gateway-config.mts';
import { publishTailnetCertificate } from '../platform/gateway-access.mts';
import { defaultCloudConfig, readCloudConfig } from './build-cloud-web.mts';

type TailnetListener = {
  directory: string;
  address: string | undefined;
  hostname: string | undefined;
  port: number;
  interfaceName: string | undefined;
  peers: string[];
  tlsSource?: 'acme' | 'tailscale';
  cloudOrigin?: string | undefined;
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
};
// Sets only the "remote" listener of gateways.json; the local listener is kept. No changes
// to Tailscale, Windows Firewall, DNS, certificates or hardware ownership are made here.
// tlsSource "tailscale": the MagicDNS name and Tailscale's certificate, opened directly.
// tlsSource "acme": a sibling name of the cloud site with its win-acme certificate, framed by that site.
export async function configureTailnet({
  directory,
  address,
  hostname,
  port,
  interfaceName,
  peers,
  tlsSource = 'tailscale',
  cloudOrigin,
  interfaces,
}: TailnetListener) {
  if (!Array.isArray(peers) || !peers.length || !peers.every(peer => typeof peer === 'string' && !peer.includes('/')))
    throw new Error('Specify exact peer IPv4 addresses');
  const value = {
    enabled: true,
    scope: 'tailnet',
    address,
    hostname,
    port,
    interfaceName,
    tlsSource,
    ...(cloudOrigin !== undefined && { cloudOrigin }),
    subnets: peers.map(peer => peer + '/32'),
  };
  return saveGatewayListener({ directory, id: 'remote', value, ...(interfaces && { interfaces }) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [mode, ...args] = process.argv.slice(2);
    const directory = dataDirectory();
    const [hostname, certificatePath, keyPath] = args;
    if (mode === '--publish-certificate' && args.length === 3 && hostname && certificatePath && keyPath) {
      console.log(
        JSON.stringify(await publishTailnetCertificate(directory, hostname, certificatePath, keyPath), null, 2),
      );
      console.log('Tailnet certificate published. Check Manage.cmd lan-status after the gateway refreshes.');
    } else {
      const acme = args[0] === '--acme';
      if (acme) args.shift();
      const [address, hostname, port, interfaceName, ...peers] = args;
      if (mode !== '--set-remote' || !/^[1-9][0-9]{3,4}$/.test(port || '') || !peers.length) {
        throw new Error(
          'Usage: scripts\\Configure-Tailnet.bat --set-remote [--acme] <server IPv4> <hostname> <port> "<interface name>" <peer IPv4> [peer IPv4 ...]\n' +
            '       scripts\\Configure-Tailnet.bat --publish-certificate <machine.tailnet.ts.net> "<certificate PEM>" "<private key PEM>"',
        );
      }
      const cloudOrigin = acme ? (await readCloudConfig(await defaultCloudConfig())).cloudOrigin : undefined;
      const result = await configureTailnet({
        directory,
        address,
        hostname,
        port: Number(port),
        interfaceName,
        peers,
        tlsSource: acme ? 'acme' : 'tailscale',
        cloudOrigin,
      });
      console.log(JSON.stringify(result, null, 2));
      console.log(
        'Remote listener saved in gateways.json; the local listener is unchanged. Verify the tailnet policy, the interface-scoped Windows Firewall rule and Manage.cmd lan-status.',
      );
    }
  } catch (error) {
    console.error('Tailnet configuration failed: ' + (error instanceof Error ? error.message : error));
    process.exitCode = 1;
  }
}
