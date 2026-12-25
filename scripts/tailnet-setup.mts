import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lookup, Resolver } from 'node:dns/promises';
import { mkdir, rm } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import type { NetworkInterfaceInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { connect } from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { gatewaySettings, gatewayTls, publishTailnetCertificate } from '../platform/gateway-access.mts';
import { isTailnetHostname } from '../platform/gateway-network.mts';
import { configureTailnet } from './configure-tailnet.mts';
import { currentListeners, dataDirectory } from './gateway-config.mts';
import { defaultCloudConfig, readCloudConfig } from './build-cloud-web.mts';
import type { CloudSite } from './cloud-web-artifact.mts';
import { hasCode } from './error-code.mts';
import type { Unchecked } from '../platform/unchecked.mts';

type Interfaces = NodeJS.Dict<NetworkInterfaceInfo[]>;
type TailscaleStatus = ReturnType<typeof readTailscaleStatus>;
type TlsSource = 'acme' | 'tailscale';

// Guided preparation of the "remote" gateway listener, reached over Tailscale. It runs next to
// the "local" listener and never replaces it. Everything that only reads state is the default;
// each change (certificate, listener, firewall rule, scheduled renewal, migration) needs its own
// explicit flag. Nothing here changes the tailnet policy, the router, DNS or the public site.
//
// Two certificate sources:
//   acme (default)  the site's sibling name (gateways.remote of the cloud configuration), with the
//                   win-acme certificate renewed as SYSTEM; the cloud site opens it in its frame.
//   tailscale       the MagicDNS name with Tailscale's certificate; opened directly, never framed.

const run = promisify(execFile);
export const defaultPort = 38739;
export const firewallRuleName = 'HomeHub-Tailnet';
const day = 86400000;
const ipv4Pattern = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

const text = (value: unknown) => (typeof value === 'string' ? value : '');
const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter(item => typeof item === 'string') : []);
const noDot = (name: unknown) => text(name).replace(/\.$/, '').toLowerCase();
const firstIpv4 = (ips: unknown) => list(ips).find(ip => ipv4Pattern.test(ip));

/** Reduce `tailscale status --json` to the few fields the gateway policy depends on. Unknown shapes fail loudly. */
export function readTailscaleStatus(json: Unchecked) {
  if (json === null || typeof json !== 'object' || Array.isArray(json) || typeof json.BackendState !== 'string') {
    throw new Error('Unexpected output from "tailscale status --json"');
  }
  const self = json.Self && typeof json.Self === 'object' ? json.Self : {};
  const listed: Unchecked[] = Object.values(json.Peer && typeof json.Peer === 'object' ? json.Peer : {});
  const peers = listed
    .filter(peer => peer && typeof peer === 'object')
    .map(peer => ({
      host: text(peer.HostName),
      name: noDot(peer.DNSName),
      os: text(peer.OS),
      address: firstIpv4(peer.TailscaleIPs),
      online: peer.Online === true,
      active: peer.Active === true,
      // Relay is also the peer's home relay region, so it proves a relayed path only while traffic is flowing.
      direct: text(peer.CurAddr) !== '',
      relay: text(peer.Relay),
    }));
  const expiry: string | null =
    typeof self.KeyExpiry === 'string' && Number.isFinite(Date.parse(self.KeyExpiry)) ? self.KeyExpiry : null;
  return {
    state: text(json.BackendState),
    magicDns: json.CurrentTailnet?.MagicDNSEnabled === true || text(json.MagicDNSSuffix) !== '',
    certDomains: list(json.CertDomains).map(noDot),
    self: {
      host: text(self.HostName),
      name: noDot(self.DNSName),
      address: firstIpv4(self.TailscaleIPs),
      online: self.Online === true,
      keyExpiry: expiry,
    },
    peers,
  };
}

/** The Windows adapter name Node reports for the Tailscale address; the gateway requires this exact name. */
export function interfaceFor(address: string, interfaces: Interfaces = networkInterfaces()) {
  const names = Object.keys(interfaces).filter(name =>
    interfaces[name]?.some(info => info.family === 'IPv4' && !info.internal && info.address === address),
  );
  return names.length === 1 ? (names[0] ?? null) : null;
}

/** Resolve names or addresses given by the owner to exact peer addresses of this tailnet, never to a range. */
export function resolvePeers(status: Pick<TailscaleStatus, 'peers'>, requested: string[]) {
  if (!requested.length) throw new Error('Name at least one client device (use "peers" to list them)');
  const found = requested.map(item => {
    const wanted = item.trim().toLowerCase();
    const matches = status.peers.filter(
      peer =>
        peer.address &&
        (peer.address === wanted ||
          peer.host.toLowerCase() === wanted ||
          peer.name === wanted ||
          peer.name.split('.')[0] === wanted),
    );
    const address = matches[0]?.address;
    if (matches.length !== 1 || !address)
      throw new Error(
        matches.length
          ? 'More than one device matches "' + item + '"; use its Tailscale address'
          : 'No device named "' + item + '" in this tailnet',
      );
    return address;
  });
  return [...new Set(found)];
}

/** The remote gateway of the cloud configuration: its name, port and the site that frames it. */
export function remoteGateway(cloud: Pick<CloudSite, 'cloudOrigin' | 'gateways'> | null) {
  const origin = cloud?.gateways?.remote;
  if (!cloud || !origin) return undefined;
  const url = new URL(origin);
  return { hostname: url.hostname, port: Number(url.port), cloudOrigin: cloud.cloudOrigin };
}

type PlanOptions = {
  status: TailscaleStatus;
  requested: string[];
  port?: number | undefined;
  interfaces?: Interfaces;
  existing?: string[];
  tls?: TlsSource;
  remote?: ReturnType<typeof remoteGateway>;
};
/** Everything the remote listener needs, derived from the live Tailscale state; throws on the first unsafe fact. */
export function planTailnet({
  status,
  requested,
  port,
  interfaces = networkInterfaces(),
  existing = [],
  tls = 'acme',
  remote,
}: PlanOptions) {
  const { self } = status;
  if (status.state !== 'Running')
    throw new Error('Tailscale is not running on this computer (state: ' + status.state + ')');
  if (!self.address) throw new Error('This computer has no Tailscale IPv4 address');
  let hostname: string;
  let cloudOrigin: string | undefined;
  if (tls === 'acme') {
    if (!remote)
      throw new Error(
        'The cloud configuration has no "remote" gateway. Add gateways.remote to config/cloud-web.local.json (see docs/cloud-web.md), or use --tls tailscale.',
      );
    if (port !== undefined && port !== remote.port)
      throw new Error('The port is fixed by gateways.remote (' + remote.port + ') so the site and the listener agree');
    ({ hostname, port, cloudOrigin } = remote);
  } else {
    if (!self.name || !isTailnetHostname(self.name))
      throw new Error('This computer has no valid MagicDNS name; enable MagicDNS in the Tailscale admin console');
    if (!status.certDomains.includes(self.name))
      throw new Error(
        'HTTPS certificates are not enabled for this computer; enable HTTPS in the DNS page of the Tailscale admin console',
      );
    hostname = self.name;
    port ??= defaultPort;
  }
  const interfaceName = interfaceFor(self.address, interfaces);
  if (!interfaceName)
    throw new Error(
      'Windows has no single adapter with the Tailscale address ' + self.address + '; is Tailscale connected?',
    );
  const peers = [...new Set([...existing, ...resolvePeers(status, requested)])];
  if (peers.includes(self.address)) throw new Error('This computer cannot be its own client');
  return {
    address: self.address,
    hostname,
    port,
    interfaceName,
    peers,
    tlsSource: tls,
    ...(cloudOrigin !== undefined && { cloudOrigin }),
  };
}

type Level = 'ok' | 'info' | 'warn' | 'fail';
type Finding = { level: Level; code: string; message: string };
type FindingOptions = {
  status: TailscaleStatus;
  interfaces?: Interfaces;
  gateway?: Awaited<ReturnType<typeof listener>>;
  local?: { origin: string } | null;
  firewall?: 'present' | 'missing' | 'unknown';
  certificateExpiresAt?: string | null;
  remote?: ReturnType<typeof remoteGateway>;
  dns?: { system: string[] | null; public: string[] | null } | null;
  reachable?: { local?: boolean; remote?: boolean };
  now?: number;
};
type Add = (level: Level, code: string, message: string) => void;
type Facts = Required<Omit<FindingOptions, 'remote'>> & { remote: FindingOptions['remote']; acme: boolean };

/** This computer in the tailnet: its state, address, name and key. */
function findSelf(add: Add, { status, interfaces, gateway, remote, now, acme }: Facts) {
  const { self } = status;
  if (status.state !== 'Running')
    add(
      'fail',
      'not-running',
      'Tailscale is not running here (state: ' + status.state + '). Sign in to Tailscale on this computer.',
    );
  else add('ok', 'running', 'Tailscale is running');
  if (!self.address) add('fail', 'no-address', 'No Tailscale IPv4 address on this computer');
  else if (!interfaceFor(self.address, interfaces))
    add('fail', 'no-interface', 'Windows has no single adapter with ' + self.address);
  else add('ok', 'interface', 'Adapter "' + interfaceFor(self.address, interfaces) + '" carries ' + self.address);
  if (!acme) {
    if (!self.name || !isTailnetHostname(self.name))
      add('fail', 'no-dns-name', 'No MagicDNS name; enable MagicDNS in the admin console');
    else if (!status.certDomains.includes(self.name))
      add('fail', 'no-https', 'HTTPS certificates are not enabled for ' + self.name + ' (admin console, DNS page)');
    else add('ok', 'https', 'HTTPS certificates are available for ' + self.name);
  }
  const certificateName = gateway?.hostname ?? (acme ? remote?.hostname : self.name);
  if (certificateName)
    add(
      'info',
      'public-name',
      'The certificate name is published in public Certificate Transparency logs; "' +
        certificateName +
        '" must not reveal private information.',
    );
  if (self.keyExpiry) {
    const days = Math.floor((Date.parse(self.keyExpiry) - now) / day);
    add(
      days < 0 ? 'fail' : 'warn',
      'key-expiry',
      days < 0
        ? "This computer's Tailscale key has expired; remote access is down until it signs in again."
        : "This computer's Tailscale key expires in " +
            days +
            ' days. For an always-on home server disable key expiry for it in the admin console (Machines), or the connection stops silently.',
    );
  } else if (self.address) add('ok', 'key-expiry', "This computer's key has no expiry date");
}

/** Whether the remote listener is set for the name and address this computer has now. */
function findListener(add: Add, { status, gateway, remote, acme }: Facts) {
  const { self } = status;
  if (!gateway) add('info', 'not-configured', 'The remote listener is not configured yet. Run "prepare".');
  else {
    const expectedName = acme ? remote?.hostname : self.name;
    if (gateway.address !== self.address || (expectedName !== undefined && gateway.hostname !== expectedName)) {
      add(
        'fail',
        'gateway-mismatch',
        'The remote listener names ' +
          gateway.hostname +
          ' / ' +
          gateway.address +
          ', but ' +
          (acme ? 'the site expects ' + (expectedName ?? '?') + ' and ' : '') +
          'Tailscale reports ' +
          self.address +
          '. Run "prepare --yes" again' +
          (acme ? ' and update the DNS record' : '') +
          '.',
      );
    } else add('ok', 'gateway', 'The remote listener is set for ' + gateway.origin);
    findClients(add, status, gateway.subnets);
  }
}

/** The devices that may connect, and the path each one uses. */
function findClients(add: Add, status: TailscaleStatus, subnets: readonly string[]) {
  for (const range of subnets) {
    const address = range.replace('/32', '');
    const peer = status.peers.find(item => item.address === address);
    if (!peer)
      add(
        'warn',
        'peer-missing',
        'Allowed client ' +
          address +
          ' is not in this tailnet any more (a reinstalled device gets a new address); replace it with "prepare --yes --add".',
      );
    else if (!peer.online)
      add('info', 'peer-offline', 'Allowed client "' + (peer.host || address) + '" is offline now');
    else if (!peer.direct && !peer.active)
      add(
        'info',
        'peer-idle',
        'Client "' +
          (peer.host || address) +
          '" is online but idle; open HomeHub on it and run "check" again to see whether the path is direct.',
      );
    else if (!peer.direct && peer.relay)
      add(
        'warn',
        'peer-relay',
        'Client "' +
          (peer.host || address) +
          '" connects through a relay (' +
          peer.relay +
          '); video may be slow. Check "tailscale status" after a minute.',
      );
    else add('ok', 'peer', 'Client "' + (peer.host || address) + '" is online' + (peer.direct ? ' (direct)' : ''));
  }
}

/** Whether the name of the remote listener leads here. */
function findDns(add: Add, { status, remote, dns, acme }: Facts) {
  const { self } = status;
  if (!acme || !remote || !dns) return;
  const exact = (addresses: string[] | null) =>
    Array.isArray(addresses) && addresses.length === 1 && addresses[0] === self.address;
  if (exact(dns.system)) add('ok', 'dns-remote', remote.hostname + ' resolves to ' + self.address);
  else if (exact(dns.public))
    add(
      'fail',
      'dns-remote',
      remote.hostname +
        ' resolves correctly through 1.1.1.1 but not on this computer (' +
        (dns.system?.join(', ') || 'no answer') +
        '). A router or filter may block private answers; set a global nameserver with "Override local DNS" in the Tailscale DNS page.',
    );
  else
    add(
      'fail',
      'dns-remote',
      remote.hostname +
        ' does not resolve to ' +
        (self.address ?? 'the Tailscale address') +
        ' (system: ' +
        (dns.system?.join(', ') || 'no answer') +
        ', 1.1.1.1: ' +
        (dns.public?.join(', ') || 'no answer') +
        '). Create an A record (DNS only, not proxied) in Cloudflare.',
    );
}

/** How long the certificate of the remote listener is valid. */
function findCertificate(add: Add, { gateway, certificateExpiresAt, now, acme }: Facts) {
  if (certificateExpiresAt) {
    const days = Math.floor((Date.parse(certificateExpiresAt) - now) / day);
    const renew = acme
      ? 'check the "HomeHub-ACME renew" task of win-acme'
      : 'run "renew --yes" and schedule it with "install-renewal --yes"';
    add(
      days < 0 ? 'fail' : days < 21 ? 'warn' : 'ok',
      acme ? 'acme-remote' : 'certificate',
      days < 0
        ? 'The certificate of the remote listener has expired; ' + renew + '.'
        : 'The certificate of the remote listener is valid for ' +
            days +
            ' more days' +
            (days < 21 ? '; ' + renew : ''),
    );
  } else if (gateway)
    add(
      'fail',
      acme ? 'acme-remote' : 'certificate',
      acme
        ? 'No usable certificate for ' +
            gateway.hostname +
            '; run scripts\\Prepare-CloudCertificate.bat -Gateway remote.'
        : 'No usable published certificate; run "prepare --tls tailscale --yes".',
    );
}

/** Whether both listeners answer. */
function findAnswers(add: Add, { gateway, local, reachable }: Facts) {
  if (!local)
    add(
      'info',
      'local-listener',
      'No local listener here: the site cannot prefer a local connection on this computer (scripts\\Setup-CloudLocal.bat sets one).',
    );
  else if (reachable.local === false)
    add(
      'warn',
      'local-listener',
      'The local listener ' + local.origin + ' does not answer; is HomeHub running? Check Manage.cmd lan-status.',
    );
  else if (reachable.local === true) add('ok', 'local-listener', 'The local listener answers at ' + local.origin);
  if (gateway && reachable.remote === false)
    add(
      'fail',
      'remote-listener',
      'The remote listener does not answer with a valid certificate on ' +
        gateway.address +
        ':' +
        gateway.port +
        '; check Manage.cmd lan-status.',
    );
  else if (gateway && reachable.remote === true)
    add(
      'ok',
      'remote-listener',
      'The remote listener answers on ' +
        gateway.address +
        ':' +
        gateway.port +
        ' with a valid certificate for ' +
        gateway.hostname,
    );
}

/**
 * Read-only findings. level: ok | info | warn | fail. `fail` means remote access cannot work yet.
 * `gateway` is the remote listener, `local` the local one; `dns`, `reachable` and `certificateExpiresAt` are measured by the caller.
 */
export function tailnetFindings({
  status,
  interfaces = networkInterfaces(),
  gateway = null,
  local = null,
  firewall = 'unknown',
  certificateExpiresAt = null,
  remote = undefined,
  dns = null,
  reachable = {},
  now = Date.now(),
}: FindingOptions) {
  const out: Finding[] = [];
  const add: Add = (level, code, message) => out.push({ level, code, message });
  const acme = gateway ? gateway.tlsSource === 'acme' : remote !== undefined;
  const facts: Facts = {
    status,
    interfaces,
    gateway,
    local,
    firewall,
    certificateExpiresAt,
    remote,
    dns,
    reachable,
    now,
    acme,
  };
  findSelf(add, facts);
  findListener(add, facts);
  findDns(add, facts);
  findCertificate(add, facts);
  findAnswers(add, facts);
  if (firewall === 'missing')
    add(
      'warn',
      'firewall',
      'No "' +
        firewallRuleName +
        '" Windows Firewall rule; without one the Tailscale adapter may block the gateway port. Run "prepare --yes --firewall" as administrator.',
    );
  else if (firewall === 'present') add('ok', 'firewall', 'Windows Firewall rule "' + firewallRuleName + '" exists');
  return out;
}

/** The exact PowerShell the firewall step runs: only the Tailscale adapter, this address, this port and the named clients. */
export function firewallScript({
  address,
  port,
  interfaceName,
  peers,
}: Pick<ReturnType<typeof planTailnet>, 'address' | 'port' | 'interfaceName' | 'peers'>) {
  const quote = (value: unknown) => "'" + String(value).replaceAll("'", "''") + "'";
  if (!ipv4Pattern.test(address) || !Number.isInteger(port) || !peers.every(peer => ipv4Pattern.test(peer)))
    throw new Error('Unsafe firewall values');
  return (
    `Get-NetFirewallRule -Name ${quote(firewallRuleName)} -ErrorAction SilentlyContinue | Remove-NetFirewallRule; ` +
    `New-NetFirewallRule -Name ${quote(firewallRuleName)} -DisplayName 'HomeHub over Tailscale' -Direction Inbound -Action Allow -Profile Any -Protocol TCP ` +
    `-InterfaceAlias ${quote(interfaceName)} -LocalAddress ${quote(address)} -LocalPort ${port} -RemoteAddress ${peers.map(quote).join(',')} -EdgeTraversalPolicy Block | Out-Null`
  );
}

/** A full TLS handshake with certificate and name verification, no HTTP request: does the listener answer here? */
type TlsTarget = { host: string; port: number; servername: string; timeout?: number };
export function answersTls({ host, port, servername, timeout = 5000 }: TlsTarget) {
  return new Promise<boolean>(resolve => {
    const socket = connect({ host, port, servername, rejectUnauthorized: true, timeout });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once('secureConnect', () => done(socket.authorized));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });
}

// ---- command line (side effects live below this line) ----

async function tailscale(...args: string[]) {
  const candidates = [
    process.env.TAILSCALE_CLI,
    'tailscale',
    join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'),
  ].filter((command): command is string => Boolean(command));
  let last: unknown;
  for (const command of candidates) {
    try {
      return (await run(command, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 60000 })).stdout;
    } catch (error) {
      last = error;
      if (!hasCode(error, 'ENOENT')) break;
    }
  }
  const detail = last instanceof Error ? String(('stderr' in last && last.stderr) || last.message) : '';
  throw new Error(
    hasCode(last, 'ENOENT')
      ? 'Tailscale command line not found. Install Tailscale on this computer (set TAILSCALE_CLI to its tailscale.exe path if needed).'
      : 'tailscale ' + args[0] + ' failed: ' + detail.trim().split('\n')[0],
  );
}
const powershell = (command: string) =>
  run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 60000 });
const liveStatus = async () => readTailscaleStatus(JSON.parse(await tailscale('status', '--json')));
async function listener(directory: string, id: string) {
  const value = (await currentListeners(directory))?.[id];
  return value === undefined ? null : gatewaySettings(value, [], id);
}
async function cloudRemote() {
  return remoteGateway(await readCloudConfig(await defaultCloudConfig()).catch(() => null));
}
async function resolved(hostname: string) {
  const system = await lookup(hostname, { all: true, family: 4 }).then(
    rows => rows.map(row => row.address),
    () => null,
  );
  const resolver = new Resolver({ timeout: 4000, tries: 1 });
  resolver.setServers(['1.1.1.1']);
  return { system, public: await resolver.resolve4(hostname).catch(() => null) };
}
async function firewallState() {
  if (process.platform !== 'win32') return 'unknown';
  try {
    return (
      await powershell(
        `if (Get-NetFirewallRule -Name '${firewallRuleName}' -ErrorAction SilentlyContinue) { 'present' } else { 'missing' }`,
      )
    ).stdout.trim() === 'present'
      ? 'present'
      : 'missing';
  } catch {
    return 'unknown';
  }
}
async function issueAndPublish(directory: string, hostname: string) {
  const folder = join(directory, 'tailnet-issuance-' + randomUUID());
  await mkdir(folder, { mode: 0o700 });
  try {
    const cert = join(folder, 'certificate.pem'),
      key = join(folder, 'private-key.pem');
    await tailscale('cert', '--cert-file=' + cert, '--key-file=' + key, hostname);
    return await publishTailnetCertificate(directory, hostname, cert, key);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
type Options = {
  yes: boolean;
  firewall: boolean;
  add: boolean;
  force: boolean;
  port: number | undefined;
  tls: TlsSource;
  peers: string[];
};
function parse(argv: string[]) {
  const options: Options = {
    yes: false,
    firewall: false,
    add: false,
    force: false,
    port: undefined,
    tls: 'acme',
    peers: [],
  };
  const [command = 'check', ...rest] = argv;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    const value = rest[index + 1] ?? '';
    if (arg === '--yes') options.yes = true;
    else if (arg === '--firewall') options.firewall = true;
    else if (arg === '--add') options.add = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--port' && /^[1-9]\d{3,4}$/.test(value)) {
      options.port = Number(value);
      index++;
    } else if (arg === '--tls' && (value === 'acme' || value === 'tailscale')) {
      options.tls = value;
      index++;
    } else if (arg === '--peer' && value) {
      options.peers.push(value);
      index++;
    } else throw new Error('Unknown or incomplete option: ' + arg);
  }
  return { command, options };
}
const usage =
  'Usage: scripts\\Setup-Tailnet.bat check | peers | prepare --peer <device name or address> [--peer ...] [--tls acme|tailscale] [--port N] [--add] [--firewall] [--yes]' +
  ' | renew [--force] --yes | install-renewal --yes';

type Run = { directory: string; options: ReturnType<typeof parse>['options']; log: (line: string) => void };

/** Reads everything and says what is missing. */
async function check({ directory, log }: Run) {
  const status = await liveStatus();
  const remote = await cloudRemote();
  const gateway = await listener(directory, 'remote').catch(() => null);
  const local = await listener(directory, 'local').catch(() => null);
  const certificateExpiresAt = gateway
    ? ((await gatewayTls(directory, gateway.hostname, gateway.tlsSource).catch(() => null))?.expiresAt ?? null)
    : null;
  const acme = gateway ? gateway.tlsSource === 'acme' : remote !== undefined;
  const reachable = {
    ...(local && { local: await answersTls({ host: local.address, port: local.port, servername: local.hostname }) }),
    ...(gateway && {
      remote: await answersTls({ host: gateway.address, port: gateway.port, servername: gateway.hostname }),
    }),
  };
  const findings = tailnetFindings({
    status,
    gateway,
    local,
    firewall: await firewallState(),
    certificateExpiresAt,
    remote: acme ? remote : undefined,
    dns: acme && remote ? await resolved(remote.hostname) : null,
    reachable,
  });
  for (const item of findings) log('[' + item.level.toUpperCase().padEnd(4) + '] ' + item.message);
  if (gateway)
    log(
      '\n' +
        (gateway.cloudOrigin
          ? 'Open on every allowed device (Tailscale connected): ' +
            gateway.cloudOrigin +
            '/  (direct: ' +
            gateway.origin +
            '/)'
          : 'Open on every allowed device (Tailscale connected): ' + gateway.origin + '/'),
    );
  return findings.some(item => item.level === 'fail') ? 1 : 0;
}

/** Lists the devices of this tailnet. */
async function showPeers({ log }: Run) {
  const status = await liveStatus();
  for (const peer of status.peers)
    log(
      (peer.address || '-').padEnd(16) +
        (peer.online ? 'online ' : 'offline') +
        '  ' +
        (peer.os || '?').padEnd(10) +
        (peer.host || peer.name),
    );
  return 0;
}

/** Shows the plan of the remote listener, and carries it out with --yes. */
async function prepare({ directory, options, log }: Run) {
  const status = await liveStatus();
  const current = options.add ? await listener(directory, 'remote') : null;
  const existing = current?.subnets.map(range => range.replace('/32', '')) ?? [];
  const plan = planTailnet({
    status,
    requested: options.peers,
    port: options.port,
    existing,
    tls: options.tls,
    remote: options.tls === 'acme' ? await cloudRemote() : undefined,
  });
  log(
    'Plan: remote listener https://' +
      plan.hostname +
      ':' +
      plan.port +
      ' on ' +
      plan.address +
      ' (adapter "' +
      plan.interfaceName +
      '"), certificate: ' +
      plan.tlsSource +
      '\nAllowed clients: ' +
      plan.peers.join(', ') +
      '\nThe local listener is not changed.',
  );
  if (plan.tlsSource === 'acme') {
    const certificate = await gatewayTls(directory, plan.hostname, 'acme').catch(() => null);
    if (!certificate)
      throw new Error(
        'No valid certificate for ' +
          plan.hostname +
          ' yet. Run scripts\\Prepare-CloudCertificate.bat -Gateway remote as administrator, then repeat.',
      );
    log('Certificate (win-acme) valid until ' + certificate.expiresAt);
  }
  log(
    'Steps: ' +
      (plan.tlsSource === 'tailscale' ? 'issue and publish the Tailscale certificate, ' : '') +
      'save the remote listener in gateways.json (a backup of the current file is kept)' +
      (options.firewall ? ', create the Windows Firewall rule "' + firewallRuleName + '"' : '') +
      '.',
  );
  if (!options.yes) {
    log('Nothing changed. Repeat with --yes to apply.');
    return 0;
  }
  if (plan.tlsSource === 'tailscale')
    log('Certificate published, valid until ' + (await issueAndPublish(directory, plan.hostname)).expiresAt);
  const saved = await configureTailnet({ directory, ...plan });
  log('Remote listener saved: ' + saved.origin + (saved.backup ? ' (previous file kept in ' + saved.backup + ')' : ''));
  if (options.firewall) {
    await powershell(firewallScript(plan));
    log('Firewall rule created.');
  } else
    log(
      'No firewall change made. Run again with --firewall as administrator, or create the scoped rule yourself (see docs/tailnet.md).',
    );
  log('Next: wait about 30 seconds and run "check".');
  return 0;
}

/** Renews the certificate that Tailscale issues, when it is due. */
async function renew({ directory, options, log }: Run) {
  const gateway = await listener(directory, 'remote');
  if (!gateway) throw new Error('No remote listener is configured');
  if (gateway.tlsSource !== 'tailscale') {
    log(
      'The remote listener uses ' +
        gateway.hostname +
        ' with its win-acme certificate; win-acme renews it as SYSTEM. Nothing to do here.',
    );
    return 0;
  }
  const current = await gatewayTls(directory, gateway.hostname, 'tailscale').catch(() => null);
  if (current && !options.force && Date.parse(current.expiresAt) - Date.now() > 30 * day) {
    log('Certificate is valid until ' + current.expiresAt + '; no renewal needed.');
    return 0;
  }
  if (!options.yes) {
    log('Certificate renewal is due. Repeat with --yes to issue and publish it.');
    return 0;
  }
  const published = await issueAndPublish(directory, gateway.hostname);
  log('Certificate renewed, valid until ' + published.expiresAt);
  return 0;
}

/** Creates the daily task that renews that certificate. */
async function installRenewal({ directory, options, log }: Run) {
  const gateway = await listener(directory, 'remote').catch(() => null);
  if (gateway?.tlsSource === 'acme') {
    log('The remote listener uses a win-acme certificate, renewed by its SYSTEM task. No HomeHub task is needed.');
    return 0;
  }
  if (!options.yes) {
    log(
      'This creates the scheduled task "HomeHub Tailnet certificate" for the current Windows user (daily, only renews within 30 days of expiry). Repeat with --yes.',
    );
    return 0;
  }
  // The task keeps this path for years, so it names the entry that does not change.
  const script = fileURLToPath(new URL('./tailnet-setup.mjs', import.meta.url));
  await run(
    'schtasks.exe',
    [
      '/Create',
      '/TN',
      'HomeHub Tailnet certificate',
      '/SC',
      'DAILY',
      '/ST',
      '04:15',
      '/RL',
      'LIMITED',
      '/F',
      '/TR',
      '"' + process.execPath + '" "' + script + '" renew --yes',
    ],
    { windowsHide: true },
  );
  log(
    'Scheduled task created. It runs only while this Windows user is signed in; check it with "check" after the first renewal window.',
  );
  return 0;
}

const commands = new Map(
  Object.entries({ check, peers: showPeers, prepare, renew, 'install-renewal': installRenewal }),
);

export async function main(argv: string[], directory = dataDirectory(), log: (line: string) => void = console.log) {
  const { command, options } = parse(argv);
  const perform = commands.get(command);
  if (!perform) throw new Error(usage);
  return perform({ directory, options, log });
}

export async function runFromCommandLine() {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error('Tailnet setup failed: ' + (error instanceof Error ? error.message : error));
    process.exitCode = 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await runFromCommandLine();
