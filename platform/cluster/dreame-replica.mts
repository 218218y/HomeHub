import { createHash, randomUUID } from 'node:crypto';
import { dreameRunAccess } from './dreame-run-protocol.mts';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { optional, write } from '../paths.mts';
import { protect } from '../dpapi.mts';
import { boundedJson, isUuid, jsonObject } from './control-plane.mts';
import type { ControlPlane } from './control-plane.mts';
import type { SyncGate } from './sync-gate.mts';
import {
  dreameCloudSnapshot,
  dreameEnvelope,
  dreameKey,
  dreameReceipt,
  dreameRows,
  dreameScope,
  dreamePassPreset,
  dreamePassScope,
  dreameShortcut,
  openDreame,
  sealDreame,
} from './dreame-sync.mts';
import type { DreameCollection, DreameMutation, DreameRow, DreameScope } from './dreame-sync.mts';

type Plan = Record<string, unknown>;
type Local = {
  generation: string;
  read(): Promise<unknown>;
  replace(expected: Plan[], desired: Plan[]): Promise<void>;
};
type Cloud = Pick<ControlPlane, 'readDreameShortcuts' | 'mutateDreameShortcut'>;
type Binding = { scope: DreameScope; localDevice: string; publish: boolean; mode: 'edit' | 'pull' };
type Pending = DreameMutation & { fingerprint: string };
type Projection = { base: DreameRow[]; pending: Pending | null; rejected: Record<string, string> };

class ProjectionConflict extends Error {}

function localPlans(input: unknown, collection: DreameCollection) {
  if (!Array.isArray(input) || input.length > 12) throw new Error('Invalid local Dreame plans');
  const ids = new Set<string>();
  return input.map(item => {
    const plan = jsonObject(item);
    if (!isUuid(plan.id) || ids.has(plan.id) || (plan.format !== 1 && plan.format !== 2))
      throw new Error('Invalid local Dreame shortcut');
    if (collection === 'passes') dreamePassPreset(plan, plan.id);
    else if (plan.format === 2) dreameShortcut(plan, plan.id);
    ids.add(plan.id);
    return plan as Plan & { id: string };
  });
}

function pendingMutation(input: unknown): Pending | null {
  if (input === null) return null;
  const { id, mutationId, expectedRevision, value, fingerprint } = jsonObject(input);
  if (
    !isUuid(id) ||
    !isUuid(mutationId) ||
    typeof expectedRevision !== 'number' ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0 ||
    typeof fingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/.test(fingerprint)
  )
    throw new Error('Invalid Dreame outbox');
  return { id, mutationId, expectedRevision, value: value === null ? null : dreameEnvelope(value), fingerprint };
}

function decodeProjection(input: unknown): Projection {
  if (input === undefined) return { base: [], pending: null, rejected: {} };
  const { base, pending, rejected } = jsonObject(input);
  const conflicts = jsonObject(rejected);
  if (
    Object.keys(conflicts).length > 24 ||
    Object.entries(conflicts).some(
      ([id, hash]) => !isUuid(id) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash),
    )
  )
    throw new Error('Invalid Dreame conflict record');
  return {
    base: dreameRows(base, Number.MAX_SAFE_INTEGER, 24),
    pending: pendingMutation(pending),
    rejected: conflicts as Record<string, string>,
  };
}

function binding(value: unknown): Binding {
  const {
    origin,
    home,
    device,
    floor,
    localDevice,
    publish,
    mode = publish === true ? 'edit' : 'pull',
  } = jsonObject(value);
  if (!isUuid(localDevice) || typeof publish !== 'boolean' || (mode !== 'edit' && mode !== 'pull')) {
    throw new Error('Invalid Dreame replica binding');
  }
  return { scope: dreameScope(origin, home, device, floor), localDevice, publish, mode };
}

export function dreameReplicaEndpoint(
  port: number,
  token: string,
  generation: string,
  device: string,
  floor: string,
  collection: DreameCollection = 'exclusions',
): Local {
  const path = collection === 'passes' ? 'pass-presets' : 'replica';
  const url = `http://127.0.0.1:${port}/internal/dreame/${path}/${device}/${floor}`;
  const options = () => ({
    headers: { 'x-homehub-replica': token, 'content-type': 'application/json' },
    cache: 'no-store' as const,
    redirect: 'error' as const,
    signal: AbortSignal.timeout(4000),
  });
  return {
    generation,
    async read() {
      const reply = await fetch(url, options());
      if (reply.ok) return boundedJson(reply, 65536);
      await reply.body?.cancel();
      throw new Error('Dreame shortcut endpoint is unavailable');
    },
    async replace(expected, saved) {
      const reply = await fetch(url, { ...options(), method: 'PUT', body: JSON.stringify({ expected, saved }) });
      await reply.body?.cancel();
      if (reply.status === 409 || reply.status === 422)
        throw new ProjectionConflict('Local Dreame shortcuts changed or cannot be merged');
      if (reply.status !== 204) throw new Error('Dreame shortcut endpoint is unavailable');
    },
  };
}

export async function reconcileDreame(
  folder: string,
  scope: DreameScope,
  key: Buffer,
  cloud: Cloud,
  local: Local | null,
  mayPublish: boolean,
  collection: DreameCollection = 'exclusions',
  cloudCurrent = false,
) {
  const cached = await optional(join(folder, 'cloud.json'), undefined);
  // The cloud's head for these shortcuts has not moved, so the copy saved by the last read is current.
  const remote = dreameCloudSnapshot(
    cloudCurrent && cached !== undefined ? cached : await cloud.readDreameShortcuts(scope, null),
  );
  const before = cached === undefined ? undefined : dreameCloudSnapshot(cached);
  if (
    before &&
    (before.cursor > remote.cursor || (before.cursor === remote.cursor && !isDeepStrictEqual(before, remote)))
  ) {
    throw new Error('Dreame cloud shortcut revision regressed or changed');
  }
  const confirmed = new Map(
    remote.items.map(row => [row.id, { row, plan: openDreame(scope, row.id, row.value, key, collection) }]),
  );
  if (remote.cursor !== before?.cursor) {
    await write(join(folder, 'cloud.json'), { ...remote, head: remote.cursor });
  }
  if (!local) return { cursor: remote.cursor, count: confirmed.size, conflicts: [], pending: false, projected: false };

  if (!/^[a-f0-9]{32}$/.test(local.generation)) throw new Error('Invalid Dreame data generation');
  const path = join(folder, `projection-${local.generation}.json`);
  const state = decodeProjection(await optional(path, undefined));
  const current = localPlans(await local.read(), collection);
  const proposed = new Map<string, Plan>(current.map(item => [item.id, item]));
  const base = new Map(state.base.map(row => [row.id, row]));
  const changed = new Set<string>();
  if (state.pending && mayPublish) {
    const pending = state.pending;
    if (pending.value) openDreame(scope, pending.id, pending.value, key, collection);
    const receipt = dreameReceipt(await cloud.mutateDreameShortcut(scope, pending));
    if (receipt.status === 'conflict') state.rejected[pending.id] = pending.fingerprint;
    else {
      if (pending.value) base.set(pending.id, { id: pending.id, revision: receipt.revision, value: pending.value });
      else base.delete(pending.id);
      delete state.rejected[pending.id];
    }
    state.pending = null;
    state.base = [...base.values()].sort((a, b) => a.revision - b.revision);
    // Save the receipt's effect before reading the cloud again. Repeating an
    // interrupted request uses the same encrypted envelope and mutation UUID.
    await write(path, state);
    return {
      cursor: remote.cursor,
      count: confirmed.size,
      conflicts: Object.keys(state.rejected),
      pending: false,
      projected: true,
      published: true,
    };
  }
  let pending: Pending | null = null;
  const ids = new Set([...base.keys(), ...confirmed.keys(), ...proposed.keys()]);
  for (const id of ids) {
    const currentPlan = proposed.get(id);
    const remoteItem = confirmed.get(id);
    const last = base.get(id);
    const lastPlan = last && openDreame(scope, id, last.value, key, collection);
    if (collection === 'exclusions' && currentPlan?.format === 1) {
      if (remoteItem || last) changed.add(id);
      continue;
    }
    if (isDeepStrictEqual(currentPlan, remoteItem?.plan)) {
      if (remoteItem) base.set(id, remoteItem.row);
      else base.delete(id);
      delete state.rejected[id];
      continue;
    }
    if (isDeepStrictEqual(currentPlan, lastPlan)) {
      if (remoteItem) {
        proposed.set(id, remoteItem.plan);
        base.set(id, remoteItem.row);
      } else {
        proposed.delete(id);
        base.delete(id);
      }
      delete state.rejected[id];
      continue;
    }
    if (!mayPublish || !isDeepStrictEqual(remoteItem?.plan, lastPlan)) {
      changed.add(id);
      continue;
    }
    const expectedRevision = remoteItem?.row.revision ?? 0;
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([expectedRevision, currentPlan ?? null]))
      .digest('hex');
    if (state.rejected[id] === fingerprint) changed.add(id);
    else
      pending ??= {
        id,
        mutationId: randomUUID(),
        expectedRevision,
        value: currentPlan ? sealDreame(scope, id, currentPlan, key, collection) : null,
        fingerprint,
      };
  }
  const desired = [...proposed.values()];
  if (!isDeepStrictEqual(desired, current)) await local.replace(current, desired);
  const persistState = {
    base: [...base.values()].sort((a, b) => a.revision - b.revision),
    pending: state.pending ?? pending,
    rejected: Object.fromEntries(Object.entries(state.rejected).filter(([id]) => ids.has(id))),
  };
  if (!isDeepStrictEqual(state, persistState)) await write(path, persistState);
  return {
    cursor: remote.cursor,
    count: confirmed.size,
    conflicts: [...changed],
    pending: persistState.pending !== null,
    projected: true,
  };
}

export class DreameReplica {
  #root: string;
  #work: Promise<unknown> | null = null;
  #next = 0;
  #closed = false;
  #binding: Binding | null = null;
  #key: Buffer | null = null;
  #result: Omit<Awaited<ReturnType<typeof reconcileDreame>>, 'published'> | null = null;
  #passResult: Omit<Awaited<ReturnType<typeof reconcileDreame>>, 'published'> | null = null;
  #passState = 'disabled';
  #state = 'disabled';

  constructor(path: string) {
    this.#root = path;
  }

  status() {
    return {
      state: this.#state,
      mode: this.#binding?.mode ?? null,
      ...this.#result,
      passes: { state: this.#passState, ...this.#passResult },
    };
  }

  runAccess() {
    const binding = this.#binding;
    return !this.#closed && binding && this.#key
      ? dreameRunAccess(binding.scope, binding.localDevice, this.#key)
      : null;
  }

  async load() {
    try {
      const file = await optional(join(this.#root, 'replica.json'), undefined);
      if (file === undefined) return;
      const { settings, ciphertext } = jsonObject(file);
      const selected = binding(settings);
      if (typeof ciphertext !== 'string' || ciphertext.length > 4096) throw new Error('Invalid Dreame key vault');
      const clear = await protect('Unprotect', Buffer.from(ciphertext, 'base64'));
      try {
        const stored = jsonObject(JSON.parse(clear.toString('utf8')));
        if (!isDeepStrictEqual(selected, binding(stored.settings))) throw new Error('Dreame key vault scope changed');
        this.#key = dreameKey(stored.key);
      } finally {
        clear.fill(0);
      }
      this.#binding = selected;
      this.#state = 'waitingForApproval';
    } catch {
      this.#state = 'configurationError';
    }
  }

  async configure(value: unknown, secret: string) {
    if (this.#binding || this.#work || this.#closed) throw new Error('A Dreame replica is already configured');
    const selected = binding(value);
    const key = dreameKey(secret);
    try {
      await this.#saveBinding(selected, key);
    } catch (error) {
      key.fill(0);
      throw error;
    }
  }

  async setMode(mode: Binding['mode']) {
    if (!this.#binding || !this.#key || this.#work || this.#closed)
      throw new Error('The Dreame replica is not ready for configuration');
    if (this.#binding.mode !== mode) await this.#saveBinding({ ...this.#binding, mode }, this.#key);
    return this.status();
  }

  async #saveBinding(selected: Binding, key: Buffer) {
    const settings = {
      ...selected.scope,
      localDevice: selected.localDevice,
      publish: selected.publish,
      mode: selected.mode,
    };
    const clear = Buffer.from(JSON.stringify({ settings, key: key.toString('base64url') }));
    this.#work = (async () => {
      const ciphertext = await protect('Protect', clear);
      await fs.mkdir(this.#root, { recursive: true });
      await write(join(this.#root, 'replica.json'), { settings, ciphertext: ciphertext.toString('base64') });
      this.#key = key;
      this.#binding = selected;
      this.#next = 0;
      this.#state = this.#passState = 'waitingForApprovalOrConnection';
    })();
    try {
      await this.#work;
    } finally {
      clear.fill(0);
      this.#work = null;
    }
  }

  tick(
    context: (scope: DreameScope) => Cloud | null,
    local: (device: string, floor: string, collection: DreameCollection) => Local | null,
    gate?: Pick<SyncGate, 'due' | 'started' | 'succeeded' | 'failed' | 'touch'>,
  ) {
    const selected = this.#binding;
    const key = this.#key;
    if (!selected || !key || this.#closed || this.#work || performance.now() < this.#next) return;
    const cloud = context(selected.scope);
    if (!cloud) {
      this.#state = this.#passState = 'waitingForApprovalOrConnection';
      return;
    }
    // Keep the original on-disk namespace, even when the operator temporarily
    // withdraws editing. Receipts and the reconciliation baseline live there.
    const identity = createHash('sha256')
      .update(
        JSON.stringify({
          scope: selected.scope,
          localDevice: selected.localDevice,
          publish: selected.publish,
        }),
      )
      .digest('hex');
    const folder = join(this.#root, identity);
    const current = gate ? !gate.due('dreame-shortcuts') : false;
    if (gate && !current) gate.started('dreame-shortcuts');
    const sync = async (collection: DreameCollection) => {
      try {
        const directory = collection === 'passes' ? join(folder, 'passes') : folder;
        const scope = collection === 'passes' ? dreamePassScope(selected.scope) : selected.scope;
        await fs.mkdir(directory, { recursive: true });
        const result = await reconcileDreame(
          directory,
          scope,
          key,
          cloud,
          local(selected.localDevice, selected.scope.floor, collection),
          selected.mode === 'edit',
          collection,
          current,
        );
        const { published = false, ...shown } = { published: false, ...result };
        const state = shown.conflicts.length ? 'conflict' : shown.pending ? 'pending' : 'synced';
        // The saved cloud copy predates this computer's own edit. Reusing it would undo the edit
        // locally until the cloud's announcement arrives, so the next pass reads the cloud.
        return { state, result: shown, again: published || shown.pending, error: null };
      } catch (error) {
        const state =
          error instanceof ProjectionConflict
            ? 'localConflict'
            : error instanceof Error && 'status' in error && error.status === 403
              ? 'writeDenied'
              : 'retrying';
        return { state, result: null, again: false, error };
      }
    };
    this.#work = Promise.all([sync('exclusions'), sync('passes')])
      .then(([exclusions, passes]) => {
        this.#state = exclusions.state;
        this.#result = exclusions.result ?? this.#result;
        this.#passState = passes.state;
        this.#passResult = passes.result ?? this.#passResult;
        if (this.#state === 'retrying' || this.#passState === 'retrying') {
          if (!current) gate?.failed('dreame-shortcuts', this.#state === 'retrying' ? exclusions.error : passes.error);
        } else if (!current) gate?.succeeded('dreame-shortcuts');
        if (exclusions.again || passes.again) gate?.touch('dreame-shortcuts');
      })
      .finally(() => {
        this.#work = null;
        this.#next = performance.now() + (this.#state === 'retrying' || this.#state === 'writeDenied' ? 15000 : 5000);
      });
    return this.#work;
  }

  async close() {
    this.#closed = true;
    await this.#work?.catch(() => {});
    this.#key?.fill(0);
    this.#key = null;
  }
}
