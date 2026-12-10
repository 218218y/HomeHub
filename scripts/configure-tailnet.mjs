import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { saveGatewayConfiguration } from './gateway-config.mjs';

// Explicit replacement of the existing gateway mode; no changes to Tailscale,
// Windows Firewall, DNS, certificates or hardware ownership are made here.
export async function configureTailnet({ directory, address, hostname, port, interfaceName, peers, interfaces }) {
  if (!Array.isArray(peers) || !peers.length || !peers.every(peer => typeof peer === 'string' && !peer.includes('/'))) throw new Error('Specify exact peer IPv4 addresses');
  const value = { enabled: true, scope: 'tailnet', address, hostname, port, interfaceName, tlsSource: 'tailscale', subnets: peers.map(peer => peer + '/32') };
  return saveGatewayConfiguration({ directory, value, interfaces });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [mode, address, hostname, port, interfaceName, ...peers] = process.argv.slice(2);
    if (mode !== '--replace-gateway' || !/^[1-9][0-9]{3,4}$/.test(port || '') || !peers.length) {
      throw new Error('Usage: Configure-Tailnet.bat --replace-gateway <server IPv4> <machine.tailnet.ts.net> <port> "<interface name>" <peer IPv4> [peer IPv4 ...]');
    }
    const directory = resolve(process.env.HOMEHUB_DATA || join(process.env.LOCALAPPDATA, 'HomeHub'));
    const result = await configureTailnet({ directory, address, hostname, port: Number(port), interfaceName, peers });
    console.log(JSON.stringify(result, null, 2));
    console.log('Tailnet configuration saved. Verify the tailnet policy, interface-scoped Windows Firewall rule and Manage.cmd lan-status. Open the private origin directly.');
  } catch (error) { console.error('Tailnet configuration failed: ' + error.message); process.exitCode = 1; }
}
