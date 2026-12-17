import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { gatewaySettings, gatewayTls, publishTailnetCertificate } from '../platform/gateway-access.mjs';
import { isTailnetHostname } from '../platform/gateway-network.mts';
import { configureTailnet } from './configure-tailnet.mjs';

// Guided preparation of the private Tailscale gateway. Everything that only reads state is the default;
// each change (certificate, gateway file, firewall rule, scheduled renewal) needs its own explicit flag.
// Nothing here changes the tailnet policy, the router or the public Cloudflare site.

const run = promisify(execFile);
export const defaultPort = 38739;
export const firewallRuleName = 'HomeHub-Tailnet';
const day = 86400000;
const ipv4Pattern = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

const text = value => typeof value === 'string' ? value : '';
const list = value => Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
const noDot = name => text(name).replace(/\.$/, '').toLowerCase();
const firstIpv4 = ips => list(ips).find(ip => ipv4Pattern.test(ip));

/** Reduce `tailscale status --json` to the few fields the gateway policy depends on. Unknown shapes fail loudly. */
export function readTailscaleStatus(json) {
  if (json === null || typeof json !== 'object' || Array.isArray(json) || typeof json.BackendState !== 'string') {
    throw new Error('Unexpected output from "tailscale status --json"');
  }
  const self = json.Self && typeof json.Self === 'object' ? json.Self : {};
  const peers = Object.values(json.Peer && typeof json.Peer === 'object' ? json.Peer : {}).filter(peer => peer && typeof peer === 'object').map(peer => ({
    host: text(peer.HostName), name: noDot(peer.DNSName), os: text(peer.OS), address: firstIpv4(peer.TailscaleIPs), online: peer.Online === true, active: peer.Active === true,
    // Relay is also the peer's home relay region, so it proves a relayed path only while traffic is flowing.
    direct: text(peer.CurAddr) !== '', relay: text(peer.Relay),
  }));
  const expiry = typeof self.KeyExpiry === 'string' && Number.isFinite(Date.parse(self.KeyExpiry)) ? self.KeyExpiry : null;
  return {
    state: json.BackendState, magicDns: json.CurrentTailnet?.MagicDNSEnabled === true || text(json.MagicDNSSuffix) !== '',
    certDomains: list(json.CertDomains).map(noDot),
    self: { host: text(self.HostName), name: noDot(self.DNSName), address: firstIpv4(self.TailscaleIPs), online: self.Online === true, keyExpiry: expiry },
    peers,
  };
}

/** The Windows adapter name Node reports for the Tailscale address; the gateway requires this exact name. */
export function interfaceFor(address, interfaces = networkInterfaces()) {
  const names = Object.keys(interfaces).filter(name => interfaces[name]?.some(info => info.family === 'IPv4' && !info.internal && info.address === address));
  return names.length === 1 ? names[0] : null;
}

/** Resolve names or addresses given by the owner to exact peer addresses of this tailnet, never to a range. */
export function resolvePeers(status, requested) {
  if (!requested.length) throw new Error('Name at least one client device (use "peers" to list them)');
  const found = requested.map(item => {
    const wanted = item.trim().toLowerCase();
    const matches = status.peers.filter(peer => peer.address && (peer.address === wanted || peer.host.toLowerCase() === wanted || peer.name === wanted || peer.name.split('.')[0] === wanted));
    if (matches.length !== 1) throw new Error(matches.length ? 'More than one device matches "' + item + '"; use its Tailscale address' : 'No device named "' + item + '" in this tailnet');
    return matches[0].address;
  });
  return [...new Set(found)];
}

/** Everything the gateway file needs, derived from the live Tailscale state; throws on the first unsafe fact. */
export function planTailnet({ status, requested, port = defaultPort, interfaces = networkInterfaces(), existing = [] }) {
  const { self } = status;
  if (status.state !== 'Running') throw new Error('Tailscale is not running on this computer (state: ' + status.state + ')');
  if (!self.address) throw new Error('This computer has no Tailscale IPv4 address');
  if (!self.name || !isTailnetHostname(self.name)) throw new Error('This computer has no valid MagicDNS name; enable MagicDNS in the Tailscale admin console');
  if (!status.certDomains.includes(self.name)) throw new Error('HTTPS certificates are not enabled for this computer; enable HTTPS in the DNS page of the Tailscale admin console');
  const interfaceName = interfaceFor(self.address, interfaces);
  if (!interfaceName) throw new Error('Windows has no single adapter with the Tailscale address ' + self.address + '; is Tailscale connected?');
  const peers = [...new Set([...existing, ...resolvePeers(status, requested)])];
  if (peers.includes(self.address)) throw new Error('This computer cannot be its own client');
  return { address: self.address, hostname: self.name, port, interfaceName, peers };
}

/** Read-only findings. level: ok | info | warn | fail. `fail` means remote access cannot work yet. */
export function tailnetFindings({ status, interfaces = networkInterfaces(), gateway = null, firewall = 'unknown', certificateExpiresAt = null, now = Date.now() }) {
  const out = [];
  const add = (level, code, message) => out.push({ level, code, message });
  const { self } = status;
  if (status.state !== 'Running') add('fail', 'not-running', 'Tailscale is not running here (state: ' + status.state + '). Sign in to Tailscale on this computer.');
  else add('ok', 'running', 'Tailscale is running');
  if (!self.address) add('fail', 'no-address', 'No Tailscale IPv4 address on this computer');
  else if (!interfaceFor(self.address, interfaces)) add('fail', 'no-interface', 'Windows has no single adapter with ' + self.address);
  else add('ok', 'interface', 'Adapter "' + interfaceFor(self.address, interfaces) + '" carries ' + self.address);
  if (!self.name || !isTailnetHostname(self.name)) add('fail', 'no-dns-name', 'No MagicDNS name; enable MagicDNS in the admin console');
  else if (!status.certDomains.includes(self.name)) add('fail', 'no-https', 'HTTPS certificates are not enabled for ' + self.name + ' (admin console, DNS page)');
  else add('ok', 'https', 'HTTPS certificates are available for ' + self.name);
  if (self.name) add('info', 'public-name', 'The certificate name is published in public Certificate Transparency logs; "' + self.name + '" must not reveal private information. Rename the computer in Tailscale first if it does.');
  if (self.keyExpiry) {
    const days = Math.floor((Date.parse(self.keyExpiry) - now) / day);
    add(days < 0 ? 'fail' : 'warn', 'key-expiry', days < 0 ? 'This computer\'s Tailscale key has expired; remote access is down until it signs in again.'
      : 'This computer\'s Tailscale key expires in ' + days + ' days. For an always-on home server disable key expiry for it in the admin console (Machines), or the connection stops silently.');
  } else if (self.address) add('ok', 'key-expiry', 'This computer\'s key has no expiry date');
  if (!gateway) add('info', 'not-configured', 'The gateway is not configured for Tailscale yet. Run "prepare".');
  else if (gateway.scope !== 'tailnet') add('info', 'other-gateway', 'The gateway currently uses the "' + gateway.scope + '" scope; "prepare --yes" replaces it and keeps a backup.');
  else {
    if (gateway.address !== self.address || gateway.hostname !== self.name) add('fail', 'gateway-mismatch', 'lan.json names ' + gateway.hostname + ' / ' + gateway.address + ', but Tailscale reports ' + self.name + ' / ' + self.address + '. Run "prepare --yes" again.');
    else add('ok', 'gateway', 'The gateway is set for ' + gateway.origin);
    for (const range of gateway.subnets) {
      const address = range.replace('/32', '');
      const peer = status.peers.find(item => item.address === address);
      if (!peer) add('warn', 'peer-missing', 'Allowed client ' + address + ' is not in this tailnet any more (a reinstalled device gets a new address); replace it with "prepare --yes --add".');
      else if (!peer.online) add('info', 'peer-offline', 'Allowed client "' + (peer.host || address) + '" is offline now');
      else if (!peer.direct && !peer.active) add('info', 'peer-idle', 'Client "' + (peer.host || address) + '" is online but idle; open HomeHub on it and run "check" again to see whether the path is direct.');
      else if (!peer.direct && peer.relay) add('warn', 'peer-relay', 'Client "' + (peer.host || address) + '" connects through a relay (' + peer.relay + '); video may be slow. Check "tailscale status" after a minute.');
      else add('ok', 'peer', 'Client "' + (peer.host || address) + '" is online' + (peer.direct ? ' (direct)' : ''));
    }
  }
  if (certificateExpiresAt) {
    const days = Math.floor((Date.parse(certificateExpiresAt) - now) / day);
    add(days < 0 ? 'fail' : days < 21 ? 'warn' : 'ok', 'certificate', days < 0 ? 'The published certificate has expired; run "renew --yes".' :
      'The published certificate is valid for ' + days + ' more days' + (days < 21 ? '; run "renew --yes" and schedule it with "install-renewal --yes"' : ''));
  } else if (gateway?.scope === 'tailnet') add('fail', 'certificate', 'No usable published certificate; run "prepare --yes".');
  if (firewall === 'missing') add('warn', 'firewall', 'No "' + firewallRuleName + '" Windows Firewall rule; without one the Tailscale adapter may block the gateway port. Run "prepare --yes --firewall" as administrator.');
  else if (firewall === 'present') add('ok', 'firewall', 'Windows Firewall rule "' + firewallRuleName + '" exists');
  return out;
}

/** The exact PowerShell the firewall step runs: only the Tailscale adapter, this address, this port and the named clients. */
export function firewallScript({ address, port, interfaceName, peers }) {
  const quote = value => "'" + String(value).replaceAll("'", "''") + "'";
  if (!ipv4Pattern.test(address) || !Number.isInteger(port) || !peers.every(peer => ipv4Pattern.test(peer))) throw new Error('Unsafe firewall values');
  return `Get-NetFirewallRule -Name ${quote(firewallRuleName)} -ErrorAction SilentlyContinue | Remove-NetFirewallRule; ` +
    `New-NetFirewallRule -Name ${quote(firewallRuleName)} -DisplayName 'HomeHub over Tailscale' -Direction Inbound -Action Allow -Profile Any -Protocol TCP ` +
    `-InterfaceAlias ${quote(interfaceName)} -LocalAddress ${quote(address)} -LocalPort ${port} -RemoteAddress ${peers.map(quote).join(',')} -EdgeTraversalPolicy Block | Out-Null`;
}

// ---- command line (side effects live below this line) ----

async function tailscale(...args) {
  const candidates = [process.env.TAILSCALE_CLI, 'tailscale', join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe')].filter(Boolean);
  let last;
  for (const command of candidates) {
    try { return (await run(command, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 60000 })).stdout; }
    catch (error) { last = error; if (error.code !== 'ENOENT') break; }
  }
  throw new Error(last?.code === 'ENOENT' ? 'Tailscale command line not found. Install Tailscale on this computer (set TAILSCALE_CLI to its tailscale.exe path if needed).' : 'tailscale ' + args[0] + ' failed: ' + (last?.stderr || last?.message || '').trim().split('\n')[0]);
}
const powershell = command => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 60000 });
const liveStatus = async () => readTailscaleStatus(JSON.parse(await tailscale('status', '--json')));
async function currentGateway(directory) {
  try { return gatewaySettings(JSON.parse((await readFile(join(directory, 'lan.json'), 'utf8')).replace(/^\uFEFF/, ''))); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function firewallState() {
  if (process.platform !== 'win32') return 'unknown';
  try { return (await powershell(`if (Get-NetFirewallRule -Name '${firewallRuleName}' -ErrorAction SilentlyContinue) { 'present' } else { 'missing' }`)).stdout.trim() === 'present' ? 'present' : 'missing'; }
  catch { return 'unknown'; }
}
async function issueAndPublish(directory, hostname) {
  const folder = join(directory, 'tailnet-issuance-' + randomUUID());
  await mkdir(folder, { mode: 0o700 });
  try {
    const cert = join(folder, 'certificate.pem'), key = join(folder, 'private-key.pem');
    await tailscale('cert', '--cert-file=' + cert, '--key-file=' + key, hostname);
    return await publishTailnetCertificate(directory, hostname, cert, key);
  } finally { await rm(folder, { recursive: true, force: true }); }
}
function parse(argv) {
  const options = { yes: false, firewall: false, add: false, force: false, port: defaultPort, peers: [] };
  const [command = 'check', ...rest] = argv;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === '--yes') options.yes = true;
    else if (arg === '--firewall') options.firewall = true;
    else if (arg === '--add') options.add = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--port' && /^[1-9]\d{3,4}$/.test(rest[index + 1] || '')) options.port = Number(rest[++index]);
    else if (arg === '--peer' && rest[index + 1]) options.peers.push(rest[++index]);
    else throw new Error('Unknown or incomplete option: ' + arg);
  }
  return { command, options };
}
const usage = 'Usage: Setup-Tailnet.bat check | peers | prepare --peer <device name or address> [--peer ...] [--port N] [--add] [--firewall] [--yes] | renew [--force] --yes | install-renewal --yes';

export async function main(argv, directory = resolve(process.env.HOMEHUB_DATA || join(process.env.LOCALAPPDATA, 'HomeHub')), log = console.log) {
  const { command, options } = parse(argv);
  if (command === 'check') {
    const status = await liveStatus();
    const gateway = await currentGateway(directory);
    let certificateExpiresAt = null;
    if (gateway?.scope === 'tailnet') certificateExpiresAt = (await gatewayTls(directory, gateway.hostname, 'tailscale').catch(() => null))?.expiresAt ?? null;
    const findings = tailnetFindings({ status, gateway, firewall: await firewallState(), certificateExpiresAt });
    for (const item of findings) log('[' + item.level.toUpperCase().padEnd(4) + '] ' + item.message);
    if (gateway?.scope === 'tailnet') log('\nOpen on every allowed device (Tailscale connected): ' + gateway.origin + '/');
    return findings.some(item => item.level === 'fail') ? 1 : 0;
  }
  if (command === 'peers') {
    const status = await liveStatus();
    for (const peer of status.peers) log((peer.address || '-').padEnd(16) + (peer.online ? 'online ' : 'offline') + '  ' + (peer.os || '?').padEnd(10) + (peer.host || peer.name));
    return 0;
  }
  if (command === 'prepare') {
    const status = await liveStatus();
    const existing = options.add ? (await currentGateway(directory))?.subnets.map(range => range.replace('/32', '')) ?? [] : [];
    const plan = planTailnet({ status, requested: options.peers, port: options.port, existing });
    log('Plan: gateway https://' + plan.hostname + ':' + plan.port + ' on ' + plan.address + ' (adapter "' + plan.interfaceName + '")\nAllowed clients: ' + plan.peers.join(', '));
    log('Steps: issue and publish the Tailscale certificate, replace the gateway file (a backup of the current one is kept)' + (options.firewall ? ', create the Windows Firewall rule "' + firewallRuleName + '"' : '') + '.');
    if (!options.yes) { log('Nothing changed. Repeat with --yes to apply.'); return 0; }
    const published = await issueAndPublish(directory, plan.hostname);
    log('Certificate published, valid until ' + published.expiresAt);
    const saved = await configureTailnet({ directory, address: plan.address, hostname: plan.hostname, port: plan.port, interfaceName: plan.interfaceName, peers: plan.peers });
    log('Gateway file saved: ' + saved.origin + (saved.backup ? ' (previous settings kept in ' + saved.backup + ')' : ''));
    if (options.firewall) { await powershell(firewallScript(plan)); log('Firewall rule created.'); }
    else log('No firewall change made. Run again with --firewall as administrator, or create the scoped rule yourself (see docs/tailnet.md).');
    log('Next: wait about 30 seconds and run "check".');
    return 0;
  }
  if (command === 'renew') {
    const gateway = await currentGateway(directory);
    if (gateway?.scope !== 'tailnet') throw new Error('The gateway is not configured for Tailscale');
    const current = await gatewayTls(directory, gateway.hostname, 'tailscale').catch(() => null);
    if (current && !options.force && Date.parse(current.expiresAt) - Date.now() > 30 * day) { log('Certificate is valid until ' + current.expiresAt + '; no renewal needed.'); return 0; }
    if (!options.yes) { log('Certificate renewal is due. Repeat with --yes to issue and publish it.'); return 0; }
    const published = await issueAndPublish(directory, gateway.hostname);
    log('Certificate renewed, valid until ' + published.expiresAt);
    return 0;
  }
  if (command === 'install-renewal') {
    if (!options.yes) { log('This creates the scheduled task "HomeHub Tailnet certificate" for the current Windows user (daily, only renews within 30 days of expiry). Repeat with --yes.'); return 0; }
    const script = fileURLToPath(import.meta.url);
    await run('schtasks.exe', ['/Create', '/TN', 'HomeHub Tailnet certificate', '/SC', 'DAILY', '/ST', '04:15', '/RL', 'LIMITED', '/F',
      '/TR', '"' + process.execPath + '" "' + script + '" renew --yes'], { windowsHide: true });
    log('Scheduled task created. It runs only while this Windows user is signed in; check it with "check" after the first renewal window.');
    return 0;
  }
  throw new Error(usage);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { console.error('Tailnet setup failed: ' + error.message); process.exitCode = 1; });
}
