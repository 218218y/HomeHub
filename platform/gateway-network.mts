import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { NetworkInterfaceInfo } from 'node:os';
import { cloudOrigins } from './cloud-origin.mjs';

export type GatewayScope = 'lan' | 'this-pc' | 'tailnet';
export type GatewayTlsSource = 'acme' | 'tailscale';
export interface GatewayNetworkSettings {
  address: string;
  hostname: string;
  port: number;
  subnets: readonly string[];
  origin: string;
  scope: GatewayScope;
  interfaceName: string | undefined;
  cloudOrigin: string | undefined;
  tlsSource: GatewayTlsSource | undefined;
  accepts(peer: string | undefined): boolean;
}
interface Subnet { network: number; bits: number }
const privateRanges = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];
const tailnetReserved = ['100.100.0.0/24', '100.100.100.0/24', '100.115.92.0/23'];
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const mask = (bits: number) => (0xffffffff << (32 - bits)) >>> 0;
function ipv4(address: unknown): number {
  return typeof address === 'string' && isIPv4(address) ? address.split('.').reduce((value, octet) => value * 256 + Number(octet), 0) : NaN;
}
function subnet(text: unknown): Subnet | null {
  const match = typeof text === 'string' && /^([0-9.]+)\/([1-9]|[12][0-9]|3[0-2])$/.exec(text);
  if (!match) return null;
  const address = ipv4(match[1]);
  const bits = Number(match[2]);
  const network = (address & mask(bits)) >>> 0;
  return address === network ? { network, bits } : null;
}
function contains(range: Subnet, address: number) {
  return Number.isInteger(address) && ((address & mask(range.bits)) >>> 0) === range.network;
}
function inRanges(ranges: readonly string[], address: number, minimumBits = 32) {
  return ranges.some(text => {
    const range = subnet(text);
    return range !== null && range.bits <= minimumBits && contains(range, address);
  });
}
function tailnetAddress(address: number) {
  return inRanges(['100.64.0.0/10'], address) && !inRanges(tailnetReserved, address);
}
const dnsLabel = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const tailnetHostname = new RegExp('^' + dnsLabel + '\\.' + dnsLabel + '\\.ts\\.net$');
const dnsHostname = new RegExp('^(?:' + dnsLabel + '\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$');

export function isTailnetHostname(hostname: string) {
  return tailnetHostname.test(hostname) && hostname.trim() === hostname;
}

/** The network policy is explicit; a private or CGNAT address alone is not authentication. */
export function gatewaySettings(value: unknown, reserved: readonly number[] = []): GatewayNetworkSettings | null {
  if (value === null) return null;
  if (!object(value) || Object.keys(value).some(key => !['enabled','address','hostname','port','subnets','cloudOrigin','scope','tlsSource','interfaceName'].includes(key)) ||
      typeof value.enabled !== 'boolean') throw new Error('Invalid LAN gateway settings');
  if (!value.enabled) return null;
  const { address, hostname, port, subnets, interfaceName, tlsSource } = value;
  const scope = value.scope === undefined ? 'lan' : value.scope;
  if (scope !== 'lan' && scope !== 'this-pc' && scope !== 'tailnet') throw new Error('Invalid gateway scope');
  if (typeof address !== 'string' || !isIPv4(address) || typeof hostname !== 'string' || hostname.length > 253 ||
      !(dnsHostname.test(hostname) || hostname === address) || typeof port !== 'number' || !Number.isInteger(port) ||
      port < 1024 || port > 65535 || reserved.includes(port) || !Array.isArray(subnets) || !subnets.length || subnets.length > 16 ||
      !subnets.every((item): item is string => typeof item === 'string') || new Set(subnets).size !== subnets.length) {
    throw new Error('Invalid LAN gateway address, port or subnets');
  }
  const networks = subnets.map(subnet);
  const parsedAddress = ipv4(address);
  if (scope === 'tailnet') {
    // Only explicit IPv4 peers, not the whole carrier-grade NAT block, and no public-site frame.
    if (!tailnetAddress(parsedAddress) || !isTailnetHostname(hostname) || tlsSource !== 'tailscale' || value.cloudOrigin !== undefined ||
        typeof interfaceName !== 'string' || interfaceName.length < 1 || interfaceName.length > 128 || interfaceName.trim() !== interfaceName ||
        /[\x00-\x1f\x7f]/.test(interfaceName) || !networks.every(range => range !== null && range.bits === 32 && tailnetAddress(range.network))) {
      throw new Error('Invalid tailnet gateway policy');
    }
  } else {
    if (interfaceName !== undefined || (tlsSource !== undefined && (tlsSource !== 'acme' || isIPv4(hostname)))) throw new Error('Invalid LAN TLS source or interface');
    const allowed = scope === 'this-pc' ? address === '127.0.0.1' && value.cloudOrigin !== undefined && subnets.length === 1 && subnets[0] === '127.0.0.1/32' :
      inRanges(privateRanges, parsedAddress) && networks.every(range => range !== null && inRanges(privateRanges, range.network, range.bits));
    if (!allowed) throw new Error('Invalid LAN gateway address, port or subnets');
  }
  const origin = 'https://' + hostname + ':' + port;
  const cloudOrigin = value.cloudOrigin === undefined ? undefined : cloudOrigins(value.cloudOrigin, origin).cloudOrigin;
  return { address, hostname, port, subnets: Object.freeze([...subnets]), origin, scope,
    interfaceName: typeof interfaceName === 'string' ? interfaceName : undefined, cloudOrigin,
    tlsSource: tlsSource === 'acme' || tlsSource === 'tailscale' ? tlsSource : undefined,
    accepts: peer => networks.some(range => range !== null && contains(range, ipv4(peer))) };
}

/** Require the explicitly selected local interface and address on every host reconciliation.
 * This is not an attestation of Tailscale identity; the OS firewall and tailnet policy are required independently.
 */
export function verifyGatewayInterface(settings: GatewayNetworkSettings | null, interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()) {
  if (settings?.scope !== 'tailnet') return;
  const name = settings.interfaceName;
  if (name === undefined || !Object.hasOwn(interfaces, name) || !interfaces[name]?.some(info =>
    info.family === 'IPv4' && !info.internal && info.address === settings.address)) {
    throw new Error('Configured tailnet IPv4 address is not assigned to the selected interface');
  }
}

interface BindingSettings {
  origin: string;
  address: string;
  cloudOrigin?: string | undefined;
  subnets?: readonly string[] | undefined;
  scope?: GatewayScope | undefined;
  interfaceName?: string | undefined;
  tlsSource?: string | undefined;
}
/** Preserve the existing LAN cookie binding; a tailnet grant additionally binds to its network scope and interface. */
export function gatewayBinding(settings: BindingSettings) {
  const common = [settings.origin, settings.address, settings.cloudOrigin ?? null, [...(settings.subnets ?? [])].sort()];
  return JSON.stringify(settings.scope === 'tailnet' ? [...common, 'tailnet', settings.interfaceName] : common);
}
export function gatewayTrustBoundary(settings: BindingSettings | null | undefined) {
  return settings ? JSON.stringify([gatewayBinding(settings), settings.scope ?? 'lan', settings.tlsSource ?? 'local']) : null;
}
