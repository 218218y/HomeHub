import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { createSecureContext, rootCertificates } from 'node:tls';
import { optional, write } from './paths.mjs';
import { writeAtomicJson } from '../shared/node/atomic-json.mjs';
import { isTailnetHostname } from './gateway-network.mts';
export { gatewaySettings } from './gateway-network.mts';
import { lanApps } from './gateway-policy.mts';

const namePattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const keyPattern = /^[A-Za-z0-9_-]{43}$/;
const hexPattern = /^[a-f0-9]{64}$/;
const lifetime = 8 * 60 * 60 * 1000;
export const rememberedDays = 30;
const rememberedLifetime = rememberedDays * 24 * 60 * 60 * 1000;
export const sessionAge = remember => (remember ? rememberedLifetime : lifetime) / 1000;
const cookieName = '__Host-homehub-lan';
const digest = text => createHash('sha256').update(text).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
const plain = value => value && typeof value === 'object' && !Array.isArray(value);

// win-acme owns this directory, outside the user-writable application data and
// outside backups/public website assets. Never execute renewal hooks from source.
export function acmePemDirectory(hostname, programFiles = process.env.ProgramW6432 || process.env.ProgramFiles) {
  if (!programFiles || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(hostname) || hostname.length > 253) {
    throw new Error('Invalid managed ACME certificate directory');
  }
  return join(programFiles, 'HomeHub-ACME', 'certificates', hostname);
}

let publicRoots;
// Validate the entire export, not just the first certificate. During a renewal
// win-acme writes separate PEM files; incomplete/untrusted exports must not
// replace the current TLS context. Browser validation remains authoritative.
export function validateAcmeChain(pem, roots, now = Date.now()) {
  const text = pem.toString('utf8');
  const pattern = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
  const blocks = text.match(pattern) || [];
  if (blocks.length < 2 || blocks.length > 8 || text.replace(pattern, '').trim()) throw new Error('Incomplete managed ACME certificate chain');
  const chain = blocks.map(block => new X509Certificate(block));
  const valid = cert => now >= +cert.validFromDate && now < +cert.validToDate;
  if (chain[0].ca || chain.some(cert => !valid(cert))) throw new Error('Invalid managed ACME certificate validity');
  for (let i = 1; i < chain.length; i++) {
    const child = chain[i - 1], parent = chain[i];
    if (!parent.ca || !child.checkIssued(parent) || !child.verify(parent.publicKey)) throw new Error('Invalid managed ACME certificate chain');
  }
  const last = chain.at(-1);
  const anchors = roots ?? (publicRoots ??= rootCertificates.map(pem => new X509Certificate(pem)));
  if (!anchors.some(root => valid(root) && root.ca && (last.fingerprint256 === root.fingerprint256 ||
    (last.checkIssued(root) && last.verify(root.publicKey))))) throw new Error('Managed ACME chain is not anchored in a public root');
  return Math.min(...chain.map(cert => +cert.validToDate));
}

const maxPemBytes = 256 * 1024;
async function readCertificateFile(path, maxBytes = maxPemBytes) {
  const info = await fs.lstat(path);
  if (!info.isFile() || info.size > maxBytes) throw new Error('Invalid LAN certificate file');
  const file = await fs.readFile(path);
  if (file.length > maxBytes) throw new Error('Invalid LAN certificate file');
  return file;
}

function tailnetCertificatePath(directory, hostname) {
  if (!isTailnetHostname(hostname)) throw new Error('Invalid Tailnet certificate hostname');
  return join(directory, 'tailnet-tls-' + hostname + '.json');
}

async function readTailnetCertificate(directory, hostname) {
  const file = await readCertificateFile(tailnetCertificatePath(directory, hostname), 4 * maxPemBytes + 512).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!file) return null;
  let pair;
  try { pair = JSON.parse(file.toString('utf8')); }
  catch { throw new Error('Invalid published Tailnet certificate'); }
  if (pair?.format !== 1 || typeof pair.certificate !== 'string' || typeof pair.privateKey !== 'string' ||
      Buffer.byteLength(pair.certificate) > maxPemBytes || Buffer.byteLength(pair.privateKey) > maxPemBytes) {
    throw new Error('Invalid published Tailnet certificate');
  }
  return [Buffer.from(pair.certificate), Buffer.from(pair.privateKey)];
}

function certificateContext(hostname, cert, key, publicChain, anchors) {
  const leaf = new X509Certificate(cert);
  const now = Date.now();
  const matches = isIPv4(hostname) ? leaf.checkIP(hostname) : leaf.checkHost(hostname, { subject: 'never', wildcards: false });
  if (!matches || leaf.ca || now < +leaf.validFromDate || now >= +leaf.validToDate) throw new Error('LAN certificate does not cover the configured host or has expired');
  const expires = publicChain ? validateAcmeChain(cert, anchors) : +leaf.validToDate;
  const options = { cert, key, minVersion: /** @type {const} */ ('TLSv1.2') };
  createSecureContext(options); // Reject a mismatched key before replacing a live context.
  return { options, expiresAt: new Date(expires).toISOString() };
}

/**
 * Publish an already-issued pair in one rename after validating it. The CLI and gateway use Node's bundled public roots.
 * @param {string} directory
 * @param {string} hostname
 * @param {string} certificatePath
 * @param {string} keyPath
 * @param {X509Certificate[]} [anchors]
 */
export async function publishTailnetCertificate(directory, hostname, certificatePath, keyPath, anchors = undefined) {
  if (!(await fs.lstat(directory)).isDirectory()) throw new Error('Install HomeHub and use its existing data directory');
  const path = tailnetCertificatePath(directory, hostname);
  const [cert, key] = await Promise.all([readCertificateFile(certificatePath), readCertificateFile(keyPath)]);
  // Store only textual PEM, so the payload used on reload matches the validated bytes.
  const certificate = cert.toString('utf8'), privateKey = key.toString('utf8');
  if (/[^\x09\r\n\x20-\x7e]/.test(certificate) || /[^\x09\r\n\x20-\x7e]/.test(privateKey)) throw new Error('Invalid Tailnet certificate encoding');
  const { expiresAt } = certificateContext(hostname, cert, key, true, anchors);
  await writeAtomicJson(path, { format: 1, certificate, privateKey });
  return { path, hostname, expiresAt };
}

/**
 * @param {string} directory
 * @param {string} hostname
 * @param {string | undefined} [tlsSource]
 * @returns {Promise<{options: import('node:https').ServerOptions, expiresAt: string}>}
 */
export async function gatewayTls(directory, hostname, tlsSource) {
  if (tlsSource !== undefined && tlsSource !== 'acme' && tlsSource !== 'tailscale') throw new Error('Unknown LAN TLS source');
  const managed = tlsSource === 'acme';
  const tailnet = tlsSource === 'tailscale';
  if (managed) directory = acmePemDirectory(hostname);
  const stem = managed ? hostname : tailnet ? 'tailnet' : 'lan';
  const pair = tailnet ? await readTailnetCertificate(directory, hostname) : null;
  const [cert, key] = pair ?? await Promise.all([
    readCertificateFile(join(directory, stem + (managed ? '-chain.pem' : '-cert.pem'))),
    readCertificateFile(join(directory, stem + '-key.pem')),
  ]);
  return certificateContext(hostname, cert, key, managed || tailnet);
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
  // Only token digests are written to disk, together with the account store so
  // revocation and key rotation cannot leave a usable remembered session behind.
  const sessions = new Map();
  let epoch = 0;
  let pending = Promise.resolve();
  function serialized(work) {
    const operation = pending.then(work);
    pending = operation.catch(() => {});
    return operation;
  }
  function closeConnections(session) {
    for (const close of session.connections) close();
    session.connections.clear();
  }
  function forget(id) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    clearTimeout(session.timer);
    closeConnections(session);
  }
  function add(record) {
    const session = { ...record, connections: new Set(), timer: undefined };
    sessions.set(record.id, session);
    function armExpiry() {
      if (sessions.get(record.id) !== session) return;
      const remaining = session.expires - Date.now();
      if (remaining <= 0) return forget(record.id);
      // Node's timeout is limited to a signed 32-bit millisecond delay (~24.8 days).
      // Recheck the absolute expiry; a long session must not expire after 1 ms.
      session.timer = setTimeout(armExpiry, Math.min(remaining, 0x7fffffff)).unref();
    }
    armExpiry();
  }
  const validRecord = record => plain(record) && typeof record.id === 'string' && hexPattern.test(record.id) &&
    typeof record.name === 'string' && accounts.has(record.name) &&
    typeof record.peer === 'string' && isIPv4(record.peer) &&
    typeof record.binding === 'string' && hexPattern.test(record.binding) &&
    Number.isSafeInteger(record.expires) && record.expires > Date.now() && record.expires <= Date.now() + rememberedLifetime &&
    record.remember === true;
  if (Array.isArray(saved.sessions) && saved.sessions.length <= 128) {
    for (const record of saved.sessions) if (validRecord(record) && !sessions.has(record.id)) {
      const { id, name, peer, binding, expires } = record;
      add({ id, name, peer, binding, expires, remember: true });
    }
  }
  function persist(nextAccounts, records) {
    return write(file, { format: 1, accounts: [...nextAccounts.values()], sessions: [...records]
      .filter(record => record.remember && record.expires > Date.now())
      .map(({ id, name, peer, binding, expires }) => ({ id, name, peer, binding, expires, remember: true })) });
  }
  function update(action, name, role, resources) {
    if (action === 'list' && !name) return [...accounts.values()].map(({ digest: _, ...record }) => record);
    if (!['set', 'revoke', 'grant'].includes(action) || typeof name !== 'string' || !namePattern.test(name)) throw new Error('Use lan-account list, set NAME ROLE APPS, grant NAME APP, or revoke NAME');
    return serialized(async () => {
      const next = new Map(accounts);
      let key;
      if (action === 'set') {
        const apps = resources === 'all' ? lanApps : (resources || '').split(',');
        if (!validAccount({ name, role, apps }) || (!accounts.has(name) && accounts.size >= 32)) throw new Error('Invalid LAN role, app list or account limit');
        key = secret();
        next.set(name, { name, role, apps, digest: digest(key) });
      } else if (action === 'grant') {
        const account = next.get(name);
        if (!account) throw new Error('LAN account not found');
        if (!lanApps.includes(role) || resources !== undefined) throw new Error('Invalid LAN role or app list');
        next.set(name, { ...account, apps: [...new Set([...account.apps, role])] });
      } else if (!next.delete(name)) throw new Error('LAN account not found');
      const records = [...sessions.values()].filter(session => action === 'grant' || session.name !== name);
      await persist(next, records);
      accounts = next;
      if (action !== 'grant') for (const [id, session] of sessions) if (session.name === name) forget(id);
      if (action === 'grant') return { name, role: next.get(name).role, apps: next.get(name).apps };
      return key ? { name, role, apps: next.get(name).apps, accessKey: key } : { revoked: name };
    });
  }
  function login(name, key, peer, binding, remember = false, replace) {
    return serialized(async () => {
      const account = accounts.get(name);
      if (!keyPattern.test(key || '') || !timingSafeEqual(Buffer.from(digest(key), 'hex'),
        Buffer.from(account?.digest || '0'.repeat(64), 'hex')) || !account || !isIPv4(peer)) return null;
      for (const [id, session] of sessions) if (session.expires <= Date.now()) forget(id);
      if (sessions.size - Number(sessions.has(replace)) >= 128) return null;
      const token = secret();
      const record = { id: digest(token), name, peer, binding: digest(binding),
        expires: Date.now() + (remember ? rememberedLifetime : lifetime), remember };
      if (remember || sessions.get(replace)?.remember) {
        await persist(accounts, [...sessions.values()].filter(session => session.id !== replace).concat(record));
      }
      forget(replace);
      add(record);
      return token;
    });
  }
  function current(req, binding) {
    const token = cookieValue(req.headers, cookieName);
    if (!keyPattern.test(token || '')) return null;
    const id = digest(token);
    const session = sessions.get(id);
    if (!session || session.expires <= Date.now() || session.peer !== req.socket.remoteAddress || session.binding !== digest(binding)) return null;
    const account = accounts.get(session.name);
    return account ? { id, account, epoch } : null;
  }
  function end(id) {
    return serialized(async () => {
      if (sessions.get(id)?.remember) await persist(accounts, [...sessions.values()].filter(session => session.id !== id));
      forget(id);
    });
  }
  function track(session, stream, close) {
    const active = sessions.get(session.id);
    if (!active || session.epoch !== epoch || active.expires <= Date.now() || stream.destroyed || active.connections.size >= 24) return false;
    active.connections.add(close);
    stream.once('close', () => active.connections.delete(close));
    return true;
  }
  // Listener restarts and normal process shutdown close all streams. Remembered
  // grants remain bound to their original gateway configuration and expiry.
  function shutdown() {
    // Remembered credentials survive a listener restart, but authorization
    // handles obtained by the old listener do not.
    epoch++;
    for (const [id, session] of sessions) {
      if (session.remember) closeConnections(session);
      else forget(id);
    }
  }
  return { update, login, current, end, track, shutdown };
}
