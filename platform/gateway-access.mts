import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { createSecureContext, rootCertificates } from 'node:tls';
import { optional, write } from './paths.mts';
import { isTailnetHostname } from './gateway-network.mts';
export { gatewaySettings } from './gateway-network.mts';
import { lanApps } from './gateway-policy.mts';
import { deviceName } from './gateway-device.mts';

const namePattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const keyPattern = /^[A-Za-z0-9_-]{43}$/;
const hexPattern = /^[a-f0-9]{64}$/;
const lifetime = 8 * 60 * 60 * 1000;
const day = 24 * 60 * 60 * 1000;
/** How long a remembered device may stay unused. Browsers keep a cookie for 400 days at most. */
const rememberedLifetime = 365 * day;
const maxSessions = 128;
/** The open requests and sockets of one signed-in browser. A page of recordings holds two for every camera. */
const streamLimit = 96;
/** How the list of signed-in devices names a session: neither its token nor its whole digest. */
export const sessionDevice = (id: string) => id.slice(0, 32);
export const sessionAge = (remember: boolean) => (remember ? rememberedLifetime : lifetime) / 1000;
const cookieName = '__Host-homehub-lan';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
const plain = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

type Role = 'view' | 'control';
type AccountRecord = { name: string; role: Role; apps: import('./gateway-policy.mts').LanApp[]; digest: string };
type SessionRecord = {
  id: string;
  name: string;
  peer: string;
  binding: string;
  expires: number;
  remember: boolean;
  /** What the device calls itself. This and the two times are unknown for a session saved before they were kept. */
  device: string | null;
  created: number | null;
  seen: number | null;
};
type Session = SessionRecord & { connections: Set<() => void>; timer: NodeJS.Timeout | undefined };

// win-acme owns this directory, outside the user-writable application data and
// outside backups/public website assets. Never execute renewal hooks from source.
export function acmePemDirectory(
  hostname: string,
  programFiles: string | undefined = process.env.ProgramW6432 || process.env.ProgramFiles,
) {
  if (
    !programFiles ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(hostname) ||
    hostname.length > 253
  ) {
    throw new Error('Invalid managed ACME certificate directory');
  }
  return join(programFiles, 'HomeHub-ACME', 'certificates', hostname);
}

let publicRoots: X509Certificate[] | undefined;
// Validate the entire export, not just the first certificate. During a renewal
// win-acme writes separate PEM files; incomplete/untrusted exports must not
// replace the current TLS context. Browser validation remains authoritative.
export function validateAcmeChain(pem: Buffer | string, roots?: X509Certificate[], now: number = Date.now()) {
  const text = typeof pem === 'string' ? pem : pem.toString('utf8');
  const pattern = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
  const blocks = text.match(pattern) || [];
  if (blocks.length < 2 || blocks.length > 8 || text.replace(pattern, '').trim())
    throw new Error('Incomplete managed ACME certificate chain');
  const chain = blocks.map(block => new X509Certificate(block));
  const valid = (cert: X509Certificate) => now >= +cert.validFromDate && now < +cert.validToDate;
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
async function readCertificateFile(path: string, maxBytes: number = maxPemBytes) {
  const info = await fs.lstat(path);
  if (!info.isFile() || info.size > maxBytes) throw new Error('Invalid LAN certificate file');
  const file = await fs.readFile(path);
  if (file.length > maxBytes) throw new Error('Invalid LAN certificate file');
  return file;
}

function tailnetCertificatePath(directory: string, hostname: string) {
  if (!isTailnetHostname(hostname)) throw new Error('Invalid Tailnet certificate hostname');
  return join(directory, 'tailnet-tls-' + hostname + '.json');
}

async function readTailnetCertificate(directory: string, hostname: string): Promise<[Buffer, Buffer] | null> {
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

function certificateContext(
  hostname: string,
  cert: Buffer,
  key: Buffer,
  publicChain: boolean,
  anchors?: X509Certificate[],
) {
  const leaf = new X509Certificate(cert);
  const now = Date.now();
  const matches = isIPv4(hostname)
    ? leaf.checkIP(hostname)
    : leaf.checkHost(hostname, { subject: 'never', wildcards: false });
  if (!matches || leaf.ca || now < +leaf.validFromDate || now >= +leaf.validToDate)
    throw new Error('LAN certificate does not cover the configured host or has expired');
  const expires = publicChain ? validateAcmeChain(cert, anchors) : +leaf.validToDate;
  const options = { cert, key, minVersion: 'TLSv1.2' as const };
  createSecureContext(options); // Reject a mismatched key before replacing a live context.
  return { options, expiresAt: new Date(expires).toISOString() };
}

/** Publish an already-issued pair in one rename after validating it. The CLI and gateway use Node's bundled public roots. */
export async function publishTailnetCertificate(
  directory: string,
  hostname: string,
  certificatePath: string,
  keyPath: string,
  anchors: X509Certificate[] | undefined = undefined,
) {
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

export async function gatewayTls(
  directory: string,
  hostname: string,
  tlsSource?: string | undefined,
): Promise<{ options: import('node:https').ServerOptions; expiresAt: string }> {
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

function validAccount(entry: unknown) {
  return (
    plain(entry) &&
    typeof entry.name === 'string' &&
    namePattern.test(entry.name) &&
    (entry.role === 'view' || entry.role === 'control') &&
    Array.isArray(entry.apps) &&
    entry.apps.length > 0 &&
    new Set(entry.apps).size === entry.apps.length &&
    entry.apps.every(id => (lanApps as readonly unknown[]).includes(id))
  );
}
export function cookieValue(headers: { cookie?: string | undefined }, name: string) {
  const values = (headers.cookie || '')
    .split(';')
    .map(part => part.trim())
    .filter(part => part.startsWith(name + '='));
  const [value, ...others] = values;
  return value !== undefined && others.length === 0 ? value.slice(name.length + 1) : null;
}
export const sessionCookie = (value: string, age: number = lifetime / 1000): string =>
  cookieName + '=' + value + '; Path=/; Max-Age=' + age + '; Secure; HttpOnly; SameSite=Strict';

export async function gatewayAccess(directory: string) {
  const file = join(directory, 'lan-accounts.json');
  const saved = await optional(file, { format: 1, accounts: [] });
  if (
    saved?.format !== 1 ||
    !Array.isArray(saved.accounts) ||
    saved.accounts.length > 32 ||
    saved.accounts.some(
      (record: Record<string, unknown>) =>
        !validAccount(record) || typeof record.digest !== 'string' || !hexPattern.test(record.digest),
    ) ||
    new Set(saved.accounts.map((record: AccountRecord) => record.name)).size !== saved.accounts.length
  ) {
    throw new Error('Invalid LAN account store');
  }
  let accounts: Map<string, AccountRecord> = new Map(
    saved.accounts.map((record: AccountRecord) => [record.name, record]),
  );
  // Only token digests are written to disk, together with the account store so
  // revocation and key rotation cannot leave a usable remembered session behind.
  const sessions: Map<string, Session> = new Map();
  // Authorization handles carry the epoch of their listener's binding. Closing one
  // listener fences only its own handles; a process shutdown fences all of them.
  let epoch = 0;
  const listenerEpochs: Map<string, number> = new Map();
  const epochOf = (bindingDigest: string) => epoch + (listenerEpochs.get(bindingDigest) ?? 0);
  let pending: Promise<unknown> = Promise.resolve();
  function serialized<T>(work: () => Promise<T>): Promise<T> {
    const operation = pending.then(work);
    pending = operation.catch(() => {});
    return operation;
  }
  function closeConnections(session: Session) {
    for (const close of session.connections) close();
    session.connections.clear();
  }
  function forget(id: string) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    clearTimeout(session.timer);
    closeConnections(session);
  }
  function add(record: SessionRecord) {
    const session: Session = { ...record, connections: new Set(), timer: undefined };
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
  const validRecord = (record: unknown): record is SessionRecord =>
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
    record.remember === true;
  const savedTime = (value: unknown) => (Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : null);
  if (Array.isArray(saved.sessions) && saved.sessions.length <= maxSessions) {
    for (const record of saved.sessions)
      if (validRecord(record) && !sessions.has(record.id)) {
        const { id, name, peer, binding, expires } = record;
        add({
          id,
          name,
          peer,
          binding,
          expires,
          remember: true,
          device: typeof record.device === 'string' && record.device.length <= 64 ? record.device : null,
          created: savedTime(record.created),
          seen: savedTime(record.seen),
        });
      }
  }
  function persist(nextAccounts: Map<string, AccountRecord>, records: SessionRecord[]) {
    return write(file, {
      format: 1,
      accounts: [...nextAccounts.values()],
      sessions: [...records]
        .filter(record => record.remember && record.expires > Date.now())
        .map(({ id, name, peer, binding, expires, device, created, seen }) => ({
          id,
          name,
          peer,
          binding,
          expires,
          remember: true,
          device,
          created,
          seen,
        })),
    });
  }
  /** the account role for `set`, the granted application for `grant` */
  function update(action: string, name?: string, role?: string, resources?: string) {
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
          role: role as Role,
          apps: [...apps] as AccountRecord['apps'],
          digest: digest(key),
        });
      } else if (action === 'grant') {
        const account = next.get(name);
        if (!account) throw new Error('LAN account not found');
        if (role === undefined || !(lanApps as readonly string[]).includes(role) || resources !== undefined)
          throw new Error('Invalid LAN role or app list');
        next.set(name, {
          ...account,
          apps: [...new Set([...account.apps, role as AccountRecord['apps'][number]])],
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
  /** id of the session this login supersedes */
  function login(
    name: string | undefined,
    key: string | undefined,
    peer: string | undefined,
    binding: string,
    remember: boolean = false,
    replace?: string,
    userAgent?: string,
  ) {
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
      const kept = [...sessions.values()].filter(session => session.id !== replace);
      // A browser that lost its cookie leaves its session behind. When the store is full, the
      // session that was unused for the longest time makes room instead of refusing the login.
      const dropped =
        kept.length < maxSessions ? undefined : kept.sort((a, b) => (a.seen ?? 0) - (b.seen ?? 0)).shift();
      const token = secret();
      const now = Date.now();
      const record = {
        id: digest(token),
        name: account.name,
        peer,
        binding: digest(binding),
        expires: now + (remember ? rememberedLifetime : lifetime),
        remember,
        device: deviceName(userAgent),
        created: now,
        seen: now,
      };
      if (remember || dropped?.remember || (replace !== undefined && sessions.get(replace)?.remember))
        await persist(accounts, [...kept, record]);
      if (replace !== undefined) forget(replace);
      if (dropped) forget(dropped.id);
      add(record);
      return token;
    });
  }
  function current(
    req: { headers: { cookie?: string | undefined }; socket: { remoteAddress?: string | undefined } },
    binding: string,
  ) {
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
    if (!account) return null;
    session.seen = Date.now();
    return { id, account, epoch: epochOf(session.binding) };
  }
  /**
   * Keep a remembered device that is in use signed in: at most once a day its session starts its full
   * time again, and the answer is the cookie that tells the browser the same. The token does not change,
   * so a reply that never arrived or a write that failed signs nobody out; the next day repeats both.
   */
  function renew(req: { headers: { cookie?: string | undefined; 'user-agent'?: string | undefined } }, id: string) {
    const session = sessions.get(id);
    const token = cookieValue(req.headers, cookieName);
    const expires = Date.now() + rememberedLifetime;
    if (!session?.remember || !token || Math.abs(expires - session.expires) < day) return null;
    session.expires = expires;
    session.device = deviceName(req.headers['user-agent']) ?? session.device;
    serialized(() => persist(accounts, [...sessions.values()])).catch(() => {});
    return sessionCookie(token, sessionAge(true));
  }
  /** The signed-in devices, the last used first. The listeners name the path each session belongs to. */
  function devices(listeners: readonly { binding: string; path: string }[]) {
    const paths = new Map(listeners.map(({ binding, path }) => [digest(binding), path]));
    const time = (value: number | null) => (value === null ? null : new Date(value).toISOString());
    return [...sessions.values()]
      .filter(session => session.expires > Date.now())
      .sort((a, b) => (b.seen ?? 0) - (a.seen ?? 0))
      .map(session => ({
        id: sessionDevice(session.id),
        account: session.name,
        device: session.device,
        address: session.peer,
        path: paths.get(session.binding) ?? null,
        remembered: session.remember,
        signedInAt: time(session.created),
        lastUsedAt: time(session.seen),
        expiresAt: new Date(session.expires).toISOString(),
      }));
  }
  /** Sign one device out from the home computer. Its open streams close at once. */
  async function remove(device: string) {
    const session = [...sessions.values()].find(({ id }) => sessionDevice(id) === device);
    if (!session) throw new Error('LAN device not found');
    await end(session.id);
    return { removed: device };
  }
  function end(id: string | undefined) {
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
  function track(
    session: { id: string; epoch: number },
    stream: { destroyed: boolean; once(event: 'close', listener: () => void): unknown },
    close: () => void,
  ) {
    const active = sessions.get(session.id);
    if (
      !active ||
      session.epoch !== epochOf(active.binding) ||
      active.expires <= Date.now() ||
      stream.destroyed ||
      active.connections.size >= streamLimit
    )
      return false;
    active.connections.add(close);
    stream.once('close', () => active.connections.delete(close));
    return true;
  }
  // A listener restart closes the streams of that listener; a process shutdown
  // (no binding) closes all of them. Remembered grants remain bound to their
  // original gateway configuration and expiry.
  function shutdown(binding?: string) {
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
   */
  function restrict(binding: string, accepts: (peer: string) => boolean) {
    const target = digest(binding);
    const removed = [...sessions.values()].filter(session => session.binding === target && !accepts(session.peer));
    for (const session of removed) forget(session.id);
    if (!removed.some(session => session.remember)) return Promise.resolve(removed.length);
    return serialized(async () => {
      await persist(accounts, [...sessions.values()]);
      return removed.length;
    });
  }
  return { update, login, current, renew, devices, remove, end, track, shutdown, restrict };
}
