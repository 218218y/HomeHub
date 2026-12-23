// @ts-check
import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { createSecureContext, rootCertificates } from 'node:tls';
import { optional, write } from './paths.mjs';
import { isTailnetHostname } from './gateway-network.mts';
export { gatewaySettings } from './gateway-network.mts';
import { lanApps } from './gateway-policy.mts';

const namePattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const keyPattern = /^[A-Za-z0-9_-]{43}$/;
const hexPattern = /^[a-f0-9]{64}$/;
const lifetime = 8 * 60 * 60 * 1000;
export const rememberedDays = 30;
const rememberedLifetime = rememberedDays * 24 * 60 * 60 * 1000;
/** @param {boolean} remember */
export const sessionAge = remember => (remember ? rememberedLifetime : lifetime) / 1000;
const cookieName = '__Host-homehub-lan';
/** @param {string} text */
const digest = text => createHash('sha256').update(text).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * @typedef {'view' | 'control'} Role
 * @typedef {{ name: string, role: Role, apps: import('./gateway-policy.mts').LanApp[], digest: string }} AccountRecord
 * @typedef {{ id: string, name: string, peer: string, binding: string, expires: number, remember: boolean }} SessionRecord
 * @typedef {SessionRecord & { connections: Set<() => void>, timer: NodeJS.Timeout | undefined }} Session
 */

// win-acme owns this directory, outside the user-writable application data and
// outside backups/public website assets. Never execute renewal hooks from source.
/**
 * @param {string} hostname
 * @param {string | undefined} [programFiles]
 */
export function acmePemDirectory(hostname, programFiles = process.env.ProgramW6432 || process.env.ProgramFiles) {
  if (
    !programFiles ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(hostname) ||
    hostname.length > 253
  ) {
    throw new Error('Invalid managed ACME certificate directory');
  }
  return join(programFiles, 'HomeHub-ACME', 'certificates', hostname);
}

/** @type {X509Certificate[] | undefined} */
let publicRoots;
// Validate the entire export, not just the first certificate. During a renewal
// win-acme writes separate PEM files; incomplete/untrusted exports must not
// replace the current TLS context. Browser validation remains authoritative.
/**
 * @param {Buffer | string} pem
 * @param {X509Certificate[]} [roots]
 * @param {number} [now]
 */
export function validateAcmeChain(pem, roots, now = Date.now()) {
  const text = typeof pem === 'string' ? pem : pem.toString('utf8');
  const pattern = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
  const blocks = text.match(pattern) || [];
  if (blocks.length < 2 || blocks.length > 8 || text.replace(pattern, '').trim())
    throw new Error('Incomplete managed ACME certificate chain');
  const chain = blocks.map(block => new X509Certificate(block));
  /** @param {X509Certificate} cert */
  const valid = cert => now >= +cert.validFromDate && now < +cert.validToDate;
  if (chain[0]?.ca || chain.some(cert => !valid(cert))) throw new Error('Invalid managed ACME certificate validity');
  for (let i = 1; i < chain.length; i++) {
    const child = chain[i - 1],
      parent = chain[i];
    if (!child || !parent || !parent.ca || !child.checkIssued(parent) || !child.verify(parent.publicKey))
      throw new Error('Invalid managed ACME certificate chain');
  }
  const last = chain.at(-1);
  const anchors = roots ?? (publicRoots ??= rootCertificates.map(pem => new X509Certificate(pem)));
  if (
    !last ||
    !anchors.some(
      root =>
        valid(root) &&
        root.ca &&
        (last.fingerprint256 === root.fingerprint256 || (last.checkIssued(root) && last.verify(root.publicKey))),
    )
  )
    throw new Error('Managed ACME chain is not anchored in a public root');
  return Math.min(...chain.map(cert => +cert.validToDate));
}

const maxPemBytes = 256 * 1024;
/**
 * @param {string} path
 * @param {number} [maxBytes]
 */
async function readCertificateFile(path, maxBytes = maxPemBytes) {
  const info = await fs.lstat(path);
  if (!info.isFile() || info.size > maxBytes) throw new Error('Invalid LAN certificate file');
  const file = await fs.readFile(path);
  if (file.length > maxBytes) throw new Error('Invalid LAN certificate file');
  return file;
}

/**
 * @param {string} directory
 * @param {string} hostname
 */
function tailnetCertificatePath(directory, hostname) {
  if (!isTailnetHostname(hostname)) throw new Error('Invalid Tailnet certificate hostname');
  return join(directory, 'tailnet-tls-' + hostname + '.json');
}

/**
 * @param {string} directory
 * @param {string} hostname
 * @returns {Promise<[Buffer, Buffer] | null>}
 */
async function readTailnetCertificate(directory, hostname) {
  const file = await readCertificateFile(tailnetCertificatePath(directory, hostname), 4 * maxPemBytes + 512).catch(
    error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    },
  );
  if (!file) return null;
  let pair;
  try {
    pair = JSON.parse(file.toString('utf8'));
  } catch {
    throw new Error('Invalid published Tailnet certificate');
  }
  if (
    pair?.format !== 1 ||
    typeof pair.certificate !== 'string' ||
    typeof pair.privateKey !== 'string' ||
    Buffer.byteLength(pair.certificate) > maxPemBytes ||
    Buffer.byteLength(pair.privateKey) > maxPemBytes
  ) {
    throw new Error('Invalid published Tailnet certificate');
  }
  return [Buffer.from(pair.certificate), Buffer.from(pair.privateKey)];
}

/**
 * @param {string} hostname
 * @param {Buffer} cert
 * @param {Buffer} key
 * @param {boolean} publicChain
 * @param {X509Certificate[]} [anchors]
 */
function certificateContext(hostname, cert, key, publicChain, anchors) {
  const leaf = new X509Certificate(cert);
  const now = Date.now();
  const matches = isIPv4(hostname)
    ? leaf.checkIP(hostname)
    : leaf.checkHost(hostname, { subject: 'never', wildcards: false });
  if (!matches || leaf.ca || now < +leaf.validFromDate || now >= +leaf.validToDate)
    throw new Error('LAN certificate does not cover the configured host or has expired');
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
  if (!(await fs.lstat(directory)).isDirectory())
    throw new Error('Install HomeHub and use its existing data directory');
  const path = tailnetCertificatePath(directory, hostname);
  const [cert, key] = await Promise.all([readCertificateFile(certificatePath), readCertificateFile(keyPath)]);
  // Store only textual PEM, so the payload used on reload matches the validated bytes.
  const certificate = cert.toString('utf8'),
    privateKey = key.toString('utf8');
  if (/[^\x09\r\n\x20-\x7e]/.test(certificate) || /[^\x09\r\n\x20-\x7e]/.test(privateKey))
    throw new Error('Invalid Tailnet certificate encoding');
  const { expiresAt } = certificateContext(hostname, cert, key, true, anchors);
  await write(path, { format: 1, certificate, privateKey });
  return { path, hostname, expiresAt };
}

/**
 * @param {string} directory
 * @param {string} hostname
 * @param {string | undefined} [tlsSource]
 * @returns {Promise<{options: import('node:https').ServerOptions, expiresAt: string}>}
 */
export async function gatewayTls(directory, hostname, tlsSource) {
  if (tlsSource !== undefined && tlsSource !== 'acme' && tlsSource !== 'tailscale')
    throw new Error('Unknown LAN TLS source');
  const managed = tlsSource === 'acme';
  const tailnet = tlsSource === 'tailscale';
  if (managed) directory = acmePemDirectory(hostname);
  const stem = managed ? hostname : tailnet ? 'tailnet' : 'lan';
  const pair = tailnet ? await readTailnetCertificate(directory, hostname) : null;
  const [cert, key] =
    pair ??
    (await Promise.all([
      readCertificateFile(join(directory, stem + (managed ? '-chain.pem' : '-cert.pem'))),
      readCertificateFile(join(directory, stem + '-key.pem')),
    ]));
  return certificateContext(hostname, cert, key, managed || tailnet);
}

/** @param {unknown} entry */
function validAccount(entry) {
  return (
    plain(entry) &&
    typeof entry.name === 'string' &&
    namePattern.test(entry.name) &&
    (entry.role === 'view' || entry.role === 'control') &&
    Array.isArray(entry.apps) &&
    entry.apps.length > 0 &&
    new Set(entry.apps).size === entry.apps.length &&
    entry.apps.every(id => /** @type {readonly unknown[]} */ (lanApps).includes(id))
  );
}
/**
 * @param {{ cookie?: string | undefined }} headers
 * @param {string} name
 */
export function cookieValue(headers, name) {
  const values = (headers.cookie || '')
    .split(';')
    .map(part => part.trim())
    .filter(part => part.startsWith(name + '='));
  const [value, ...others] = values;
  return value !== undefined && others.length === 0 ? value.slice(name.length + 1) : null;
}
/** @type {(value: string, age?: number) => string} */
export const sessionCookie = (value, age = lifetime / 1000) =>
  cookieName + '=' + value + '; Path=/; Max-Age=' + age + '; Secure; HttpOnly; SameSite=Strict';

/** @param {string} directory */
export async function gatewayAccess(directory) {
  const file = join(directory, 'lan-accounts.json');
  const saved = await optional(file, { format: 1, accounts: [] });
  if (
    saved?.format !== 1 ||
    !Array.isArray(saved.accounts) ||
    saved.accounts.length > 32 ||
    saved.accounts.some(
      (/** @type {Record<string, unknown>} */ record) =>
        !validAccount(record) || typeof record.digest !== 'string' || !hexPattern.test(record.digest),
    ) ||
    new Set(saved.accounts.map((/** @type {AccountRecord} */ record) => record.name)).size !== saved.accounts.length
  ) {
    throw new Error('Invalid LAN account store');
  }
  /** @type {Map<string, AccountRecord>} */
  let accounts = new Map(saved.accounts.map((/** @type {AccountRecord} */ record) => [record.name, record]));
  // Only token digests are written to disk, together with the account store so
  // revocation and key rotation cannot leave a usable remembered session behind.
  /** @type {Map<string, Session>} */
  const sessions = new Map();
  // Authorization handles carry the epoch of their listener's binding. Closing one
  // listener fences only its own handles; a process shutdown fences all of them.
  let epoch = 0;
  /** @type {Map<string, number>} */
  const listenerEpochs = new Map();
  /** @param {string} bindingDigest */
  const epochOf = bindingDigest => epoch + (listenerEpochs.get(bindingDigest) ?? 0);
  /** @type {Promise<unknown>} */
  let pending = Promise.resolve();
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @returns {Promise<T>}
   */
  function serialized(work) {
    const operation = pending.then(work);
    pending = operation.catch(() => {});
    return operation;
  }
  /** @param {Session} session */
  function closeConnections(session) {
    for (const close of session.connections) close();
    session.connections.clear();
  }
  /** @param {string} id */
  function forget(id) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    clearTimeout(session.timer);
    closeConnections(session);
  }
  /** @param {SessionRecord} record */
  function add(record) {
    /** @type {Session} */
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
  /**
   * @param {unknown} record
   * @returns {record is SessionRecord}
   */
  const validRecord = record =>
    plain(record) &&
    typeof record.id === 'string' &&
    hexPattern.test(record.id) &&
    typeof record.name === 'string' &&
    accounts.has(record.name) &&
    typeof record.peer === 'string' &&
    isIPv4(record.peer) &&
    typeof record.binding === 'string' &&
    hexPattern.test(record.binding) &&
    typeof record.expires === 'number' &&
    Number.isSafeInteger(record.expires) &&
    record.expires > Date.now() &&
    record.expires <= Date.now() + rememberedLifetime &&
    record.remember === true;
  if (Array.isArray(saved.sessions) && saved.sessions.length <= 128) {
    for (const record of saved.sessions)
      if (validRecord(record) && !sessions.has(record.id)) {
        const { id, name, peer, binding, expires } = record;
        add({ id, name, peer, binding, expires, remember: true });
      }
  }
  /**
   * @param {Map<string, AccountRecord>} nextAccounts
   * @param {SessionRecord[]} records
   */
  function persist(nextAccounts, records) {
    return write(file, {
      format: 1,
      accounts: [...nextAccounts.values()],
      sessions: [...records]
        .filter(record => record.remember && record.expires > Date.now())
        .map(({ id, name, peer, binding, expires }) => ({ id, name, peer, binding, expires, remember: true })),
    });
  }
  /**
   * @param {string} action
   * @param {string} [name]
   * @param {string} [role] the account role for `set`, the granted application for `grant`
   * @param {string} [resources]
   */
  function update(action, name, role, resources) {
    if (action === 'list' && !name) return [...accounts.values()].map(({ digest: _, ...record }) => record);
    if (!['set', 'revoke', 'grant'].includes(action) || typeof name !== 'string' || !namePattern.test(name))
      throw new Error('Use lan-account list, set NAME ROLE APPS, grant NAME APP, or revoke NAME');
    return serialized(async () => {
      const next = new Map(accounts);
      let key;
      if (action === 'set') {
        const apps = resources === 'all' ? lanApps : (resources || '').split(',');
        if (!validAccount({ name, role, apps }) || (!accounts.has(name) && accounts.size >= 32))
          throw new Error('Invalid LAN role, app list or account limit');
        key = secret();
        next.set(name, {
          name,
          role: /** @type {Role} */ (role),
          apps: /** @type {AccountRecord['apps']} */ ([...apps]),
          digest: digest(key),
        });
      } else if (action === 'grant') {
        const account = next.get(name);
        if (!account) throw new Error('LAN account not found');
        if (
          role === undefined ||
          !(/** @type {readonly string[]} */ (lanApps).includes(role)) ||
          resources !== undefined
        )
          throw new Error('Invalid LAN role or app list');
        next.set(name, {
          ...account,
          apps: [...new Set([...account.apps, /** @type {AccountRecord['apps'][number]} */ (role)])],
        });
      } else if (!next.delete(name)) throw new Error('LAN account not found');
      const records = [...sessions.values()].filter(session => action === 'grant' || session.name !== name);
      await persist(next, records);
      accounts = next;
      if (action !== 'grant') for (const [id, session] of sessions) if (session.name === name) forget(id);
      const changed = next.get(name);
      if (changed && action === 'grant') return { name, role: changed.role, apps: changed.apps };
      return changed && key ? { name, role, apps: changed.apps, accessKey: key } : { revoked: name };
    });
  }
  /**
   * @param {string | undefined} name
   * @param {string | undefined} key
   * @param {string | undefined} peer
   * @param {string} binding
   * @param {boolean} [remember]
   * @param {string} [replace] id of the session this login supersedes
   */
  function login(name, key, peer, binding, remember = false, replace) {
    return serialized(async () => {
      const account = name === undefined ? undefined : accounts.get(name);
      if (
        !key ||
        !keyPattern.test(key) ||
        !timingSafeEqual(Buffer.from(digest(key), 'hex'), Buffer.from(account?.digest || '0'.repeat(64), 'hex')) ||
        !account ||
        !peer ||
        !isIPv4(peer)
      )
        return null;
      for (const [id, session] of sessions) if (session.expires <= Date.now()) forget(id);
      if (sessions.size - Number(replace !== undefined && sessions.has(replace)) >= 128) return null;
      const token = secret();
      const record = {
        id: digest(token),
        name: account.name,
        peer,
        binding: digest(binding),
        expires: Date.now() + (remember ? rememberedLifetime : lifetime),
        remember,
      };
      if (remember || (replace !== undefined && sessions.get(replace)?.remember)) {
        await persist(accounts, [...[...sessions.values()].filter(session => session.id !== replace), record]);
      }
      if (replace !== undefined) forget(replace);
      add(record);
      return token;
    });
  }
  /**
   * @param {{ headers: { cookie?: string | undefined }, socket: { remoteAddress?: string | undefined } }} req
   * @param {string} binding
   */
  function current(req, binding) {
    const token = cookieValue(req.headers, cookieName);
    if (!token || !keyPattern.test(token)) return null;
    const id = digest(token);
    const session = sessions.get(id);
    if (
      !session ||
      session.expires <= Date.now() ||
      session.peer !== req.socket.remoteAddress ||
      session.binding !== digest(binding)
    )
      return null;
    const account = accounts.get(session.name);
    return account ? { id, account, epoch: epochOf(session.binding) } : null;
  }
  /** @param {string | undefined} id */
  function end(id) {
    return serialized(async () => {
      if (id === undefined) return;
      if (sessions.get(id)?.remember)
        await persist(
          accounts,
          [...sessions.values()].filter(session => session.id !== id),
        );
      forget(id);
    });
  }
  /**
   * @param {{ id: string, epoch: number }} session
   * @param {{ destroyed: boolean, once(event: 'close', listener: () => void): unknown }} stream
   * @param {() => void} close
   */
  function track(session, stream, close) {
    const active = sessions.get(session.id);
    if (
      !active ||
      session.epoch !== epochOf(active.binding) ||
      active.expires <= Date.now() ||
      stream.destroyed ||
      active.connections.size >= 24
    )
      return false;
    active.connections.add(close);
    stream.once('close', () => active.connections.delete(close));
    return true;
  }
  // A listener restart closes the streams of that listener; a process shutdown
  // (no binding) closes all of them. Remembered grants remain bound to their
  // original gateway configuration and expiry.
  /** @param {string} [binding] */
  function shutdown(binding) {
    // Remembered credentials survive a listener restart, but authorization
    // handles obtained by the old listener do not.
    const target = binding === undefined ? undefined : digest(binding);
    if (target === undefined) epoch++;
    else listenerEpochs.set(target, (listenerEpochs.get(target) ?? 0) + 1);
    for (const [id, session] of sessions) {
      if (target !== undefined && session.binding !== target) continue;
      if (session.remember) closeConnections(session);
      else forget(id);
    }
  }
  /**
   * A listener's permitted peers were narrowed. End the sessions of the peers it no
   * longer accepts at once, streams included, and drop them from the remembered store.
   * @param {string} binding
   * @param {(peer: string) => boolean} accepts
   */
  function restrict(binding, accepts) {
    const target = digest(binding);
    const removed = [...sessions.values()].filter(session => session.binding === target && !accepts(session.peer));
    for (const session of removed) forget(session.id);
    if (!removed.some(session => session.remember)) return Promise.resolve(removed.length);
    return serialized(async () => {
      await persist(accounts, [...sessions.values()]);
      return removed.length;
    });
  }
  return { update, login, current, end, track, shutdown, restrict };
}
