import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { optional, write } from './paths.mjs';
import { cloudOrigins } from './cloud-origin.mjs';
import { lanApps } from './gateway-policy.mts';

const privateRanges = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];
const namePattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const keyPattern = /^[A-Za-z0-9_-]{43}$/;
const hexPattern = /^[a-f0-9]{64}$/;
const lifetime = 8 * 60 * 60 * 1000;
const cookieName = '__Host-homehub-lan';
const digest = text => createHash('sha256').update(text).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
const plain = value => value && typeof value === 'object' && !Array.isArray(value);

function mask(bits) { return (0xffffffff << (32 - bits)) >>> 0; }
function ipv4(address) {
  return isIPv4(address) ? address.split('.').reduce((value, octet) => value * 256 + Number(octet), 0) : NaN;
}
function subnet(text) {
  const match = typeof text === 'string' && /^([0-9.]+)\/([1-9]|[12][0-9]|3[0-2])$/.exec(text);
  if (!match) return null;
  const address = ipv4(match[1]);
  const bits = Number(match[2]);
  const network = (address & mask(bits)) >>> 0;
  return address === network ? { network, bits } : null;
}
function contains(range, address) {
  return Number.isInteger(address) && ((address & mask(range.bits)) >>> 0) === range.network;
}

export function gatewaySettings(value, reserved = []) {
  if (value === null) return null;
  if (!plain(value) || Object.keys(value).some(key => !['enabled','address','hostname','port','subnets','cloudOrigin','scope'].includes(key)) ||
      typeof value.enabled !== 'boolean') throw new Error('Invalid LAN gateway settings');
  if (!value.enabled) return null;
  const { address, hostname, port, subnets } = value;
  const privateNetworks = privateRanges.map(subnet);
  const networks = Array.isArray(subnets) && subnets.length <= 16 && subnets.map(subnet);
  const hostValid = typeof hostname === 'string' && hostname.length <= 253 &&
    (/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(hostname) || hostname === address);
  const thisPC = value.scope === 'this-pc';
  if (value.scope !== undefined && !thisPC) throw new Error('Invalid gateway scope');
  // Explicit same-PC mode never exposes the listener to the physical LAN.
  const allowedNetwork = thisPC ? address === '127.0.0.1' && value.cloudOrigin !== undefined &&
    Array.isArray(subnets) && subnets.length === 1 && subnets[0] === '127.0.0.1/32' :
    privateNetworks.some(range => contains(range, ipv4(address))) && networks?.length &&
    networks.every(range => range && privateNetworks.some(parent => range.bits >= parent.bits && contains(parent, range.network)));
  if (!allowedNetwork || !hostValid ||
      !Number.isInteger(port) || port < 1024 || port > 65535 || reserved.includes(port)) throw new Error('Invalid LAN gateway address, port or subnets');
  const origin = 'https://' + hostname + ':' + port;
  const cloudOrigin = value.cloudOrigin === undefined ? undefined : cloudOrigins(value.cloudOrigin, origin).cloudOrigin;
  return { address, hostname, port, subnets, origin, cloudOrigin,
    accepts: peer => networks.some(range => contains(range, ipv4(peer))) };
}

/**
 * @returns {Promise<{options: import('node:https').ServerOptions, expiresAt: string}>}
 */
export async function gatewayTls(directory, hostname) {
  const readPem = async name => {
    const file = join(directory, name);
    const info = await fs.lstat(file);
    if (!info.isFile() || info.size > 256 * 1024) throw new Error('Invalid LAN certificate file');
    return fs.readFile(file);
  };
  const [cert, key] = await Promise.all([readPem('lan-cert.pem'), readPem('lan-key.pem')]);
  const leaf = new X509Certificate(cert);
  const now = Date.now();
  const matches = isIPv4(hostname) ? leaf.checkIP(hostname) : leaf.checkHost(hostname, { subject: 'never', wildcards: false });
  if (!matches || leaf.ca || now < +leaf.validFromDate || now >= +leaf.validToDate) throw new Error('LAN certificate does not cover the configured host or has expired');
  return { options: { cert, key, minVersion: 'TLSv1.2' }, expiresAt: leaf.validToDate.toISOString() };
}

function validAccount(entry) {
  return plain(entry) && typeof entry.name === 'string' && namePattern.test(entry.name) && ['view', 'control'].includes(entry.role) &&
    Array.isArray(entry.apps) && entry.apps.length > 0 && new Set(entry.apps).size === entry.apps.length &&
    entry.apps.every(id => lanApps.includes(id));
}
export function cookieValue(headers, name) {
  const values = (headers.cookie || '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(name + '='));
  return values.length === 1 ? values[0].slice(name.length + 1) : null;
}
export const sessionCookie = (value, age = lifetime / 1000) =>
  cookieName + '=' + value + '; Path=/; Max-Age=' + age + '; Secure; HttpOnly; SameSite=Strict';

export async function gatewayAccess(directory) {
  const file = join(directory, 'lan-accounts.json');
  const saved = await optional(file, { format: 1, accounts: [] });
  if (saved?.format !== 1 || !Array.isArray(saved.accounts) || saved.accounts.length > 32 ||
      saved.accounts.some(record => !validAccount(record) || typeof record.digest !== 'string' || !hexPattern.test(record.digest)) ||
      new Set(saved.accounts.map(record => record.name)).size !== saved.accounts.length) {
    throw new Error('Invalid LAN account store');
  }
  let accounts = new Map(saved.accounts.map(record => [record.name, record]));
  const sessions = new Map();
  let accountWrite = Promise.resolve();

  function end(id) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    clearTimeout(session.timer);
    for (const close of session.connections) close();
  }
  function update(action, name, role, resources) {
    if (action === 'list' && !name) return [...accounts.values()].map(({ digest: _, ...record }) => record);
    if (!['set', 'revoke'].includes(action) || typeof name !== 'string' || !namePattern.test(name)) throw new Error('Use lan-account list, set NAME ROLE APPS, or revoke NAME');
    const operation = accountWrite.then(async () => {
      const next = new Map(accounts);
      let key;
      if (action === 'set') {
        const apps = resources === 'all' ? lanApps : (resources || '').split(',');
        if (!validAccount({ name, role, apps }) || (!accounts.has(name) && accounts.size >= 32)) throw new Error('Invalid LAN role, app list or account limit');
        key = secret();
        next.set(name, { name, role, apps, digest: digest(key) });
      } else if (!next.delete(name)) throw new Error('LAN account not found');
      await write(file, { format: 1, accounts: [...next.values()] });
      accounts = next;
      for (const [id, session] of sessions) if (session.account.name === name) end(id);
      return key ? { name, role, apps: next.get(name).apps, accessKey: key } : { revoked: name };
    });
    accountWrite = operation.catch(() => {});
    return operation;
  }
  function login(name, key, peer) {
    const account = accounts.get(name);
    if (!keyPattern.test(key || '') || !timingSafeEqual(Buffer.from(digest(key), 'hex'),
      Buffer.from(account?.digest || '0'.repeat(64), 'hex')) || !account || sessions.size >= 128) return null;
    const id = secret();
    sessions.set(id, { account, peer, connections: new Set(), timer: setTimeout(() => end(id), lifetime).unref() });
    return id;
  }
  function current(req) {
    const id = cookieValue(req.headers, cookieName);
    const session = sessions.get(id);
    return session?.peer === req.socket.remoteAddress ? { id, ...session } : null;
  }
  function track(session, stream, close) {
    if (!sessions.has(session.id) || session.connections.size >= 24) return false;
    session.connections.add(close);
    stream.once('close', () => session.connections.delete(close));
    return true;
  }
  return { update, login, current, end, track, shutdown: () => { for (const id of sessions.keys()) end(id); } };
}
