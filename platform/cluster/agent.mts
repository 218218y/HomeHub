import { randomUUID } from 'node:crypto';
import { protect } from '../dpapi.mts';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { optional, write } from '../paths.mts';
import { clientKey, ControlPlane, isUuid, jsonObject, projectOrigin } from './control-plane.mts';
import { readNodeIdentity } from './identity.mts';
import { AuthRejected, NodeAuth, refreshCredential } from './node-auth.mts';
import { shadowSnapshot } from './shadow-snapshot.mts';
import type { ShadowRevisions } from './shadow-snapshot.mts';
import type { DreameScope } from './dreame-sync.mts';
import { localAuthorityHost } from './project-transport.mts';
import { RealtimeBell, type Connect } from './realtime-bell.mts';
import { isRevision } from './settings-replica.mts';
import { isScope, parseHeads, SyncGate } from './sync-gate.mts';
import { homeSettings } from '../home-settings.mts';

type Config = { format: 1; origin: string; home: string; publishableKey: string; name: string };
type StoredSession = { actor: string; refreshToken: string };
type Session = Awaited<ReturnType<NodeAuth['refresh']>>;
type State = 'standalone' | 'configurationError' | 'signInRequired' | 'pending' | 'offline' | 'denied' | 'synced';
type Snapshot = NonNullable<Extract<ReturnType<typeof shadowSnapshot>, { state: 'approved' }>['snapshot']>;

function config(input: unknown): Config {
  const { format, origin, home, publishableKey, name } = jsonObject(input);
  if (
    format !== 1 ||
    !isUuid(home) ||
    typeof name !== 'string' ||
    !name.trim() ||
    name.length > 80 ||
    /[\x00-\x1f\x7f]/u.test(name)
  ) {
    throw new Error('Invalid shadow installation configuration');
  }
  return { format, origin: projectOrigin(origin), home, publishableKey: clientKey(publishableKey), name: name.trim() };
}

export function shadowConfiguration(origin: string, home: string, publishableKey: string, name: string) {
  return config({ format: 1, origin, home, publishableKey, name });
}

function errorStatus(error: unknown) {
  return error instanceof Error && 'status' in error ? error.status : null;
}

// The heads tell when the catalogue changed. Without a change it is read again only as a safety.
const snapshotSafety = 30 * 60_000;
// The bell announces every change, so with it the heads only guard against an announcement that was
// lost. Without it they are the way in which this computer hears of a change, and the start of a run gives
// every computer only ten seconds to show itself.
const headsEvery = { bell: 300_000, alone: 5_000 };
const headsTrusted = { bell: 720_000, alone: 20_000 };
// How long the last heads stand after the bell was heard for the last time, and after a question that failed.
const bellGrace = 60_000;
const failureGrace = 90_000;
const snapshotTrusted = 15_000;

export class ShadowAgent {
  #folder: string;
  #marker: string;
  #replicaMarker: string;
  #replicaOnly = false;
  #enrollment: string[];
  #settings: Config | null = null;
  #session: Session | null = null;
  #identity: Awaited<ReturnType<typeof readNodeIdentity>> | null = null;
  #state: State = 'standalone';
  #work: Promise<unknown> | null = null;
  #next = 0;
  #failures = 0;
  #lastSync: string | null = null;
  #lastSnapshot = -Infinity;
  #connectionIssue: 'timeout' | 'service' | 'transport' | null = null;
  #connectionPhase: 'auth' | 'catalogue' | null = null;
  #snapshot: Snapshot | null = null;
  #revisions: ShadowRevisions | null = null;
  #closing = false;
  #paused = false;
  #gate = new SyncGate();
  #bell: RealtimeBell | null = null;
  #headsAfter = 0;
  #wakeSnapshot = false;
  #wakeHeads = false;
  #heard = false;
  #headsFailures = 0;
  #rank = 0;
  #wake: (() => void) | null = null;
  #connect: Connect | undefined;

  // A test passes its own connect, so that a fixture never reaches a hosted project.
  constructor(stateDirectory: string, installDirectory: string, connect?: Connect) {
    this.#connect = connect;
    this.#folder = join(stateDirectory, 'cluster');
    this.#marker = join(stateDirectory, 'cluster-shadow.json');
    this.#replicaMarker = join(stateDirectory, 'cluster-replica.json');
    this.#enrollment = [
      join(stateDirectory, 'cluster-enrollment.json'),
      join(installDirectory, 'cluster-enrollment.json'),
    ];
  }

  get shadow() {
    return this.#state !== 'standalone' && !this.#replicaOnly;
  }
  get configured() {
    return this.#settings !== null;
  }

  status() {
    return {
      mode: this.shadow ? 'shadow' : this.#replicaOnly ? 'replica' : 'standalone',
      state: this.#state,
      name: this.#settings?.name ?? null,
      nodeId: this.#identity?.nodeId ?? null,
      lastSync: this.#lastSync,
      revisions: this.#revisions,
      ...(this.#paused && { paused: true }),
      ...(this.#connectionIssue && { connectionIssue: this.#connectionIssue, connectionPhase: this.#connectionPhase }),
      writeReady: false,
    };
  }

  get paused() {
    return this.#paused;
  }
  get gate() {
    return this.#gate;
  }
  /** How many computers of the home come before this one, in the order that the owner chose. */
  get rank() {
    return this.#rank;
  }
  get bell() {
    return this.#bell?.status() ?? null;
  }

  // The supervisor loop sleeps between turns; a bell or a changed head wakes it at once.
  onWake(wake: (() => void) | null) {
    this.#wake = wake;
    this.#gate.onWake(wake);
  }

  #ring(scope: string) {
    this.#wakeHeads = true;
    if (scope === 'catalog' || scope === 'climate' || scope === 'lighting') this.#wakeSnapshot = true;
    if (isScope(scope)) this.#gate.ring(scope);
    this.#wake?.();
  }

  // Realtime is a hint. It is used only against a hosted project; a local test project polls.
  #ensureBell(settings: Config) {
    if (this.#bell || this.#paused || this.#closing || !settings.origin.startsWith('https://')) return;
    this.#bell = new RealtimeBell(
      {
        origin: settings.origin,
        publishableKey: settings.publishableKey,
        home: settings.home,
        token: () => this.#session?.accessToken ?? null,
      },
      scope => this.#ring(scope),
      this.#connect,
    );
    this.#bell.start();
  }

  #stopBell() {
    this.#bell?.stop();
    this.#bell = null;
    this.#gate.forget();
  }

  /** Stops every cloud request from this computer. The sign-in, pairing and local engines stay untouched. */
  async pause() {
    await fs.mkdir(this.#folder, { recursive: true });
    await write(join(this.#folder, 'paused.json'), { format: 1, at: new Date().toISOString() });
    this.#paused = true;
    this.#stopBell();
  }

  async resume() {
    await fs.rm(join(this.#folder, 'paused.json'), { force: true });
    this.#paused = false;
    this.#failures = 0;
    this.#next = 0;
  }

  // The catalogue is current while trusted heads say so, and for a moment after it was read.
  #freshSnapshot() {
    const current = this.#gate.known || performance.now() - this.#lastSnapshot <= snapshotTrusted;
    return !this.#paused && this.#state === 'synced' && current ? this.#snapshot : null;
  }

  configuration() {
    const snapshot = this.#freshSnapshot();
    if (!snapshot || !this.#revisions) return null;
    function definitions(rows: Snapshot['climate']) {
      return rows.flatMap(row =>
        row.value
          ? [
              {
                id: row.id,
                kind: row.kind,
                name: row.value.name,
                enabled: row.kind === 'schedule' ? row.value.enabled : null,
              },
            ]
          : [],
      );
    }
    return {
      revisions: this.#revisions,
      devices: snapshot.devices.flatMap(row =>
        row.value
          ? [
              {
                id: row.id,
                adapter: row.value.adapter,
                name: row.value.name,
                room: row.value.room,
              },
            ]
          : [],
      ),
      climate: definitions(snapshot.climate),
      lighting: definitions(snapshot.lighting),
    };
  }

  shadowDevice(adapter: string, id: string) {
    const device = this.#freshSnapshot()?.devices.find(row => row.id === id && row.value?.adapter === adapter);
    return device?.value ? { revision: device.revision, vendorRef: device.value.vendorRef } : null;
  }

  replicaApi(scope?: Pick<DreameScope, 'origin' | 'home'>) {
    const settings = this.#settings;
    const session = this.#session;
    if (
      !settings ||
      !session ||
      !this.#freshSnapshot() ||
      this.#closing ||
      performance.now() >= session.refreshAt ||
      (scope && (settings.origin !== scope.origin || settings.home !== scope.home))
    )
      return null;
    return new ControlPlane({ ...settings, accessToken: session.accessToken });
  }

  dreameLanApi() {
    const settings = this.#settings;
    const session = this.#session;
    if (
      !this.shadow ||
      !settings ||
      !session ||
      !this.#freshSnapshot() ||
      this.#closing ||
      performance.now() >= session.refreshAt ||
      !localAuthorityHost.test(new URL(settings.origin).hostname)
    )
      return null;
    return new ControlPlane({ ...settings, accessToken: session.accessToken });
  }

  dreameHistoryContext() {
    const settings = this.#settings;
    const session = this.#session;
    const node = this.#identity?.nodeId;
    // The Dreame ledger verifies the approved node and device on each RPC.
    // A failed catalogue poll must not interrupt an available run ledger.
    if (
      this.#paused ||
      !this.#replicaOnly ||
      !node ||
      settings?.origin !== homeSettings.cloudProject ||
      !session ||
      !['synced', 'offline'].includes(this.#state) ||
      this.#closing ||
      performance.now() >= session.expiresAt
    )
      return null;
    return { node, api: new ControlPlane({ ...settings, accessToken: session.accessToken }) };
  }

  planInput(adapter: 'climate' | 'lighting') {
    const snapshot = this.#freshSnapshot();
    const revisions = this.#revisions;
    if (!snapshot || !revisions) return null;
    return {
      catalog: { cursor: revisions.catalog, items: snapshot.devices.filter(row => row.value?.adapter === adapter) },
      definitions: { adapter, cursor: revisions[adapter], items: snapshot[adapter] },
    };
  }

  async load() {
    try {
      this.#paused = (await optional(join(this.#folder, 'paused.json'), undefined)) !== undefined;
      const data = await optional(this.#marker, undefined);
      const guards = await Promise.all(this.#enrollment.map(path => optional(path, undefined)));
      if (data === undefined && guards.every(guard => guard === undefined)) {
        this.#replicaOnly = true;
        const replica = await optional(this.#replicaMarker, undefined);
        if (replica === undefined) {
          this.#replicaOnly = false;
          return;
        }
        this.#settings = config(replica);
        this.#state = 'signInRequired';
        return;
      }
      const settings = config(data);
      await this.#recordEnrollment(settings, guards);
      this.#settings = settings;
      this.#state = 'signInRequired';
    } catch {
      this.#state = 'configurationError';
    }
  }

  async #recordEnrollment(settings: Config, guards: unknown[]) {
    const enrollment = { format: 1, home: settings.home, origin: settings.origin };
    for (const value of guards) {
      if (value === undefined) continue;
      const saved = jsonObject(value);
      if (saved.format !== enrollment.format || saved.home !== enrollment.home || saved.origin !== enrollment.origin) {
        throw new Error('Enrollment does not match the configured home');
      }
    }
    for (const [index, path] of this.#enrollment.entries()) {
      if (guards[index] === undefined) await write(path, enrollment);
    }
  }

  async configure(settings: Config) {
    if (this.shadow || this.#settings || this.#closing) throw new Error('Cluster installation already configured');
    this.#state = 'configurationError';
    await this.#recordEnrollment(settings, await Promise.all(this.#enrollment.map(path => optional(path, undefined))));
    await write(this.#marker, settings);
    this.#settings = settings;
    this.#state = 'signInRequired';
  }

  async configureReplica(settings: Config) {
    if (this.#settings) {
      if (
        this.#settings.origin !== settings.origin ||
        this.#settings.home !== settings.home ||
        this.#settings.publishableKey !== settings.publishableKey
      )
        throw new Error('Dreame replica must use the enrolled project and home');
      return;
    }
    if (this.shadow || this.#closing) throw new Error('Cluster enrollment is unavailable');
    await write(this.#replicaMarker, settings);
    this.#replicaOnly = true;
    this.#settings = settings;
    this.#state = 'signInRequired';
  }

  async #readVault(settings: Config): Promise<StoredSession | null> {
    const file = await optional(join(this.#folder, 'session.json'), undefined);
    if (file === undefined) return null;
    if (typeof file !== 'string' || file.length > 4096 || !/^[A-Za-z0-9+/=]+$/.test(file)) throw new AuthRejected();
    let open;
    try {
      open = await protect('Unprotect', Buffer.from(file, 'base64'));
    } catch {
      throw new AuthRejected();
    }
    try {
      const stored = jsonObject(JSON.parse(open.toString('utf8')));
      if (
        stored.origin !== settings.origin ||
        stored.home !== settings.home ||
        !isUuid(stored.actor) ||
        !refreshCredential(stored.refreshToken)
      )
        throw new AuthRejected();
      return { actor: stored.actor, refreshToken: stored.refreshToken };
    } finally {
      open.fill(0);
    }
  }

  async #writeVault(settings: Config, session: Session) {
    const clear = Buffer.from(
      JSON.stringify({
        origin: settings.origin,
        home: settings.home,
        actor: session.actor,
        refreshToken: session.refreshToken,
      }),
    );
    try {
      const ciphertext = await protect('Protect', clear);
      await fs.mkdir(this.#folder, { recursive: true });
      await write(join(this.#folder, 'session.json'), ciphertext.toString('base64'));
    } finally {
      clear.fill(0);
    }
  }

  #one<T>(task: () => Promise<T>): Promise<T> {
    if (this.#work || this.#closing) throw new Error('Shadow agent is busy');
    const work = task().finally(() => {
      this.#work = null;
    });
    this.#work = work;
    return work;
  }

  pair(email: string, password: string) {
    const settings = this.#settings;
    if (!settings) throw new Error('Shadow installation is not configured');
    return this.#one(async () => {
      const session = await new NodeAuth(settings.origin, settings.publishableKey).signIn(email, password);
      const proof = {
        ...(await readNodeIdentity(join(this.#folder, 'identity.dpapi'), settings, true)),
        code: randomUUID(),
      };
      const api = new ControlPlane({ ...settings, accessToken: session.accessToken });
      await api.pair(proof);
      await this.#writeVault(settings, session);
      this.#identity = { nodeId: proof.nodeId, publicKey: proof.publicKey };
      this.#session = session;
      this.#state = 'pending';
      this.#connectionIssue = null;
      this.#snapshot = null;
      this.#revisions = null;
      this.#lastSync = null;
      this.#next = 0;
      return proof;
    });
  }

  signOut() {
    return this.#one(async () => {
      await fs.rm(join(this.#folder, 'session.json'), { force: true });
      this.#session = null;
      this.#snapshot = null;
      this.#revisions = null;
      this.#lastSync = null;
      this.#state = this.#settings ? 'signInRequired' : this.#state;
      this.#connectionIssue = null;
      this.#next = 0;
      this.#stopBell();
      await fs.rm(join(this.#folder, 'shadow-snapshot.json'), { force: true });
    });
  }

  async close() {
    this.#closing = true;
    this.#stopBell();
    await this.#work?.catch(() => {});
    this.#session = null;
  }

  tick(now = performance.now()) {
    const settings = this.#settings;
    if (!settings || this.#paused || this.#work || this.#closing || this.#state === 'denied') return;
    const snapshotDue =
      now >= this.#next || this.#wakeSnapshot || (this.#session !== null && now >= this.#session.refreshAt);
    // Losing the bell ends the long trust that it allowed, counted from the last sign of it: a computer
    // that slept trusts nothing until it has asked. The heads are asked at once.
    const heard = this.#bell?.healthy === true;
    if (this.#heard && !heard) {
      this.#wakeHeads = true;
      this.#gate.doubt((this.#bell?.heard ?? -Infinity) + bellGrace);
    }
    this.#heard = heard;
    const headsDue = now >= this.#headsAfter || this.#wakeHeads;
    if (!snapshotDue && !headsDue) return;
    return this.#one(async () => {
      this.#wakeSnapshot = false;
      this.#wakeHeads = false;
      if (snapshotDue) await this.#snapshotPass(settings, now);
      if (
        this.#state === 'synced' &&
        this.#session &&
        this.#identity &&
        !this.#closing &&
        (now >= this.#headsAfter || headsDue)
      ) {
        await this.#headsPass(settings, this.#session, this.#identity.nodeId);
      }
    });
  }

  async #snapshotPass(settings: Config, now: number) {
    let phase: 'auth' | 'catalogue' = 'auth';
    try {
      if (!this.#session || now >= this.#session.refreshAt) {
        const stored = await this.#readVault(settings);
        if (!stored) {
          this.#session = null;
          this.#state = 'signInRequired';
          return;
        }
        const session = await new NodeAuth(settings.origin, settings.publishableKey).refresh(stored.refreshToken);
        if (session.actor !== stored.actor) throw new AuthRejected();
        await this.#writeVault(settings, session);
        this.#session = session;
      }
      this.#identity ??= await readNodeIdentity(join(this.#folder, 'identity.dpapi'), settings);
      phase = 'catalogue';
      const api = new ControlPlane({ ...settings, accessToken: this.#session.accessToken });
      const update = shadowSnapshot(await api.readShadow(this.#identity.nodeId, this.#revisions), this.#revisions);
      this.#failures = 0;
      this.#connectionIssue = null;
      if (update.state === 'pending') {
        this.#state = 'pending';
        this.#snapshot = null;
        this.#revisions = null;
        this.#lastSync = null;
        return;
      }
      if (update.snapshot)
        await write(join(this.#folder, 'shadow-snapshot.json'), {
          format: 1,
          home: settings.home,
          nodeId: this.#identity.nodeId,
          revisions: update.revisions,
          ...update.snapshot,
        });
      if (update.snapshot) this.#snapshot = update.snapshot;
      this.#revisions = update.revisions;
      this.#lastSnapshot = performance.now();
      this.#lastSync = new Date().toISOString();
      this.#state = 'synced';
      this.#ensureBell(settings);
    } catch (error) {
      const status = errorStatus(error);
      this.#connectionIssue = null;
      if (error instanceof AuthRejected || status === 401) {
        this.#session = null;
        this.#snapshot = null;
        this.#revisions = null;
        this.#lastSync = null;
        this.#state = 'signInRequired';
      } else if (status === 403) {
        this.#session = null;
        this.#snapshot = null;
        this.#state = 'denied';
        this.#revisions = null;
        this.#lastSync = null;
        await fs.rm(join(this.#folder, 'shadow-snapshot.json'), { force: true }).catch(() => {});
      } else {
        this.#state = 'offline';
        this.#connectionPhase = phase;
        this.#connectionIssue =
          (error instanceof Error && error.name === 'TimeoutError') || status === 504
            ? 'timeout'
            : typeof status === 'number' && status >= 500
              ? 'service'
              : 'transport';
      }
      this.#failures++;
    } finally {
      this.#next =
        performance.now() +
        (this.#failures
          ? Math.min(60000, 2500 * 2 ** Math.min(this.#failures, 5))
          : this.#gate.known
            ? snapshotSafety
            : 2_500) +
        Math.random() * 250;
      if (this.#state === 'signInRequired') this.#next = performance.now() + 30000;
    }
  }

  // One cheap question replaces every per-scope poll: what changed since the last answer?
  async #headsPass(settings: Config, session: Session, node: string) {
    const source = this.#bell?.healthy === true ? 'bell' : 'alone';
    // The spread keeps the home's computers from asking together.
    this.#headsAfter = performance.now() + headsEvery[source] * (1 + Math.random() * 0.05);
    try {
      const reply = jsonObject(
        await new ControlPlane({ ...settings, accessToken: session.accessToken }).syncHeads(node),
      );
      const heads = reply.state === 'approved' ? parseHeads(reply.heads) : null;
      if (!heads) {
        this.#gate.forget();
        return;
      }
      this.#headsFailures = 0;
      this.#rank = isRevision(reply.rank) ? reply.rank : 0;
      this.#gate.setPace(10_000);
      const changed = this.#gate.observe(heads, headsTrusted[source]);
      if (changed.some(scope => scope === 'catalog' || scope === 'climate' || scope === 'lighting')) {
        this.#wakeSnapshot = true;
        this.#wake?.();
      } else if (this.#state === 'synced') {
        this.#lastSync = new Date().toISOString();
        // Unchanged heads are the evidence that the last snapshot is current; it is read again only as
        // a safety net, not to find changes.
        if (this.#failures === 0) this.#next = Math.max(this.#next, this.#lastSnapshot + snapshotSafety);
      }
    } catch (error) {
      // The snapshot tells a computer that was removed from the home, or that lost the cloud, what it is.
      const status = errorStatus(error);
      this.#gate.doubt(performance.now() + failureGrace);
      if (status === 401 || status === 403 || !this.#gate.known) this.#next = 0;
      // A failure says nothing about the data: the last heads stay valid for a while, and the question is repeated with a growing pause. Reading everything instead
      // would answer a struggling project with its heaviest load.
      this.#headsFailures++;
      this.#headsAfter =
        performance.now() + Math.min(60_000, 2_000 * 2 ** Math.min(this.#headsFailures, 5)) + Math.random() * 250;
    }
  }
}
