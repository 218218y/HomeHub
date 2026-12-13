import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { optional, write } from '../paths.mjs';
import { boundedJson, isUuid, jsonObject } from './control-plane.mts';
import type { ControlPlane } from './control-plane.mts';
import { decodeDreameRun, dreameRunFence } from './dreame-lan.mts';
import type { LanTransition } from './dreame-lan.mts';
import { dreameEnvelope, dreameShortcut } from './dreame-sync.mts';
import type { DreameScope } from './dreame-sync.mts';

export type HistoryTransition = Omit<LanTransition, 'operation' | 'evidence'> & {
  operation: 'read' | 'prepare' | 'claim' | 'renew' | 'begin' | 'witness' | 'late_witness' | 'confirm' | 'abandon' | 'release' | 'cancel' | 'stopped';
  executor?: string;
  event?: string;
};

type Role = 'controller' | 'executor';
type Link = { run: string; epoch: number; stage: number; permit: string };
type Plan = { plan: ReturnType<typeof dreameShortcut>; deviceProof: string };
type Envelope = ReturnType<typeof dreameEnvelope>;
export type RunAccess = { scope: DreameScope; localDevice: string; seal(id: string, plan: Plan): Envelope; open(id: string, envelope: Envelope): Plan };
type Api = Pick<ControlPlane, 'dreameHistoryRun'>;
type Endpoint = ReturnType<typeof dreameRunEndpoint>;
type Context = { api: Api; node: string; access: RunAccess; bridge: Endpoint };
const proof = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function plan(input: unknown): Plan {
  const value = jsonObject(input);
  const shortcut = jsonObject(value.plan);
  if (!isUuid(shortcut.id) || !proof(value.deviceProof)) throw new Error('Invalid coordinated Dreame plan');
  return { plan: dreameShortcut(shortcut, shortcut.id), deviceProof: value.deviceProof };
}

export function dreameRunAccess(scope: DreameScope, localDevice: string, key: Buffer): RunAccess {
  const data = (run?: string) => Buffer.from(JSON.stringify(['HomeHub Dreame history plan v1', scope.origin, scope.home,
    scope.device, scope.floor, run ?? null]));
  const keyId = createHmac('sha256', key).update(data()).digest('base64url');
  return {
    scope, localDevice,
    seal(id, value) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
      cipher.setAAD(data(id));
      const clear = Buffer.from(JSON.stringify(plan(value)));
      try {
        const ciphertext = Buffer.concat([cipher.update(clear), cipher.final()]);
        return dreameEnvelope({ v: 1, keyId, nonce: nonce.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'),
          ciphertext: ciphertext.toString('base64url') });
      } finally { clear.fill(0); }
    },
    open(id, sealed) {
      if (sealed.keyId !== keyId) throw new Error('Dreame coordinated plan key mismatch');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.nonce, 'base64url'), { authTagLength: 16 });
      decipher.setAAD(data(id));
      decipher.setAuthTag(Buffer.from(sealed.tag, 'base64url'));
      const first = decipher.update(Buffer.from(sealed.ciphertext, 'base64url'));
      try {
        const last = decipher.final();
        const clear = Buffer.concat([first, last]);
        try { return plan(JSON.parse(clear.toString('utf8'))); }
        finally { clear.fill(0); last.fill(0); }
      } finally { first.fill(0); }
    },
  };
}

function decode(input: unknown) {
  if (input === null) return null;
  const { preferred, dispatcher, pendingHistory, lastHistory, ...legacy } = jsonObject(input);
  const run = decodeDreameRun(legacy)!;
  if (!isUuid(preferred) || (dispatcher !== null && !isUuid(dispatcher)) ||
      (pendingHistory !== null && !proof(pendingHistory)) || (lastHistory !== null && !proof(lastHistory)) ||
      (run.stage === 0) !== (lastHistory === null)) throw new Error('Invalid Dreame history ledger');
  return { ...run, preferred, dispatcher, pendingHistory, lastHistory, checkpoint: dreameEnvelope(legacy.checkpoint) };
}
type Run = NonNullable<ReturnType<typeof decode>>;

export function dreameRunEndpoint(port: number, token: string, generation: string, device: string, floor: string) {
  const call = async (path: string, payload?: unknown, timeout = 5000) => {
    const reply = await fetch(`http://127.0.0.1:${port}/internal/dreame/${path}`, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: { 'x-homehub-replica': token, 'content-type': 'application/json' },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(timeout),
    });
    if (reply.ok) return boundedJson(reply, 65536);
    await reply.body?.cancel();
    throw new Error(`Dreame coordinator endpoint returned ${reply.status}`);
  };
  return {
    generation,
    arm: () => call(`run-arm/${device}`, {}),
    disarm: () => call(`run-disarm/${device}`, {}),
    plans: () => call(`replica/${device}/${floor}`),
    identity: async (run: string) => jsonObject(await call(`run-identity/${device}/${run}`)).deviceProof,
    stage: (link: Link, value: Plan['plan']) => call(`run-stage/${device}/${floor}`, { link, plan: value }),
    grant: (link: Link | null, expires = 0) => call(`run-lease/${device}`, link && { link, expires }),
    receipt: () => call(`run-stage/${device}/${floor}`),
    verify: async (run: string, hash: string) => jsonObject(await call(`run-proof/${device}/${run}/${hash}`, undefined, 13000)).verified === true,
    stop: async (run: string, stage: number) => jsonObject(await call(`run-stop/${device}/${floor}/${run}/${stage}`, {}, 45000)).resolved === true,
  };
}

export class DreameHistoryWorker {
  #role: Role | null = null;
  #run: Run | null = null;
  #active: { link: Link; generation: string; until: number } | null = null;
  #work: Promise<unknown> | null = null;
  #closed = false;
  #state = 'disabled';
  #file: string;

  constructor(path: string) { this.#file = path; }

  async load() {
    try {
      const role = await optional(this.#file, null);
      if (role === 'controller' || role === 'executor') {
        this.#role = role;
        this.#state = 'waiting';
      } else if (role !== null) this.#state = 'configurationError';
    } catch { this.#state = 'configurationError'; }
  }

  status() {
    const run = this.#run;
    return { role: this.#role, state: this.#state, run: run && { id: run.runId,
      state: run.state, stage: run.stage, total: run.total, owner: run.owner, preferred: run.preferred,
      completionRecorded: run.pendingHistory !== null } };
  }

  async command(context: Context | null, action?: string, arg?: string, executor?: string) {
    if (action === 'status' && arg === undefined && executor === undefined) return this.status();
    if (!context) throw new Error('An approved Dreame connection and replica binding are required');
    return this.#serial(async () => {
      if (action === 'enable' && (arg === 'controller' || arg === 'executor') && executor === undefined) {
        const current = await this.#read(context);
        if (current && current.state !== 'complete' && current.state !== 'cancelled') throw new Error('A coordinated run is still active');
        await context.bridge.arm();
        await write(this.#file, arg);
        this.#role = arg;
        this.#state = 'waiting';
      } else if (action === 'disable' && arg === undefined && executor === undefined) {
        const current = await this.#read(context);
        if (current && current.state !== 'complete' && current.state !== 'cancelled') throw new Error('A coordinated run is still active');
        await context.bridge.disarm();
        await write(this.#file, null);
        this.#role = null;
        this.#state = 'disabled';
      } else if (this.#role && action === 'start' && isUuid(arg) && isUuid(executor)) {
        const saved = await context.bridge.plans();
        if (!Array.isArray(saved)) throw new Error('Dreame shortcut list is unavailable');
        const chosen = saved.find(row => jsonObject(row).id === arg);
        const id = randomUUID();
        const selected = plan({ plan: chosen, deviceProof: await context.bridge.identity(id) });
        this.#run = await this.#rpc(context, { operation: 'prepare', runId: id, executor,
          total: selected.plan.sweepPasses == null ? 1 : 2, checkpoint: context.access.seal(id, selected) });
        this.#state = 'queued';
      } else if (this.#role && action === 'cancel' && isUuid(arg) && executor === undefined) {
        const run = await this.#rpc(context, { operation: 'read', runId: arg });
        if (!run) throw new Error('Dreame coordinated run is unavailable');
        this.#run = await this.#rpc(context, { ...dreameRunFence(run), operation: 'cancel' });
        this.#state = 'cancelling';
      } else throw new Error('Use status, enable controller|executor, disable, start SHORTCUT_UUID EXECUTOR_NODE_UUID, or cancel RUN_UUID');
      return this.status();
    });
  }

  tick(context: Context | null) {
    if (!this.#role || this.#closed || this.#work) return;
    if (!context) { this.#state = 'waiting'; return; }
    return this.#serial(async () => {
      try {
        const run = await this.#read(context);
        if (!run || this.#role !== 'executor' || ['complete', 'cancelled'].includes(run.state)) return;
        if (run.state === 'cancel_review') {
          if (run.dispatcher === context.node && await context.bridge.stop(run.runId, run.stage)) {
            this.#run = await this.#rpc(context, { ...dreameRunFence(run), operation: 'stopped' });
          }
          this.#active = null;
          return;
        }
        if (run.state === 'review' && !run.pendingHistory && run.dispatcher === context.node) {
          const value = await context.bridge.receipt();
          if (value !== null) {
            const receipt = jsonObject(value);
            const link = jsonObject(receipt.link);
            if (link.run === run.runId && link.stage === run.stage && isUuid(link.permit) &&
                receipt.phase === 'completed' && proof(receipt.evidence)) {
              this.#run = await this.#rpc(context, { ...dreameRunFence(run), operation: 'late_witness',
                permit: link.permit, event: receipt.evidence });
            }
          }
          return;
        }
        const expired = Date.parse(run.leaseUntil) <= Date.now();
        if (expired) {
          if ((run.stage !== 0 || run.state !== 'ready' || run.preferred === context.node) &&
              (run.state !== 'review' || run.pendingHistory !== null)) {
            this.#run = await this.#rpc(context, { ...dreameRunFence(run), operation: 'claim' });
          }
          this.#active = null;
          return;
        }
        if (run.owner !== context.node) return;
        if (run.pendingHistory) {
          if (await context.bridge.verify(run.runId, run.pendingHistory)) {
            this.#run = await this.#rpc(context, { ...dreameRunFence(run), operation: 'confirm', event: run.pendingHistory });
            this.#active = null;
          }
          return;
        }
        if (run.state === 'dispatching') {
          await this.#observe(context, run);
          return;
        }
        if (run.state !== 'ready') return;
        if (run.lastHistory && !await context.bridge.verify(run.runId, run.lastHistory)) {
          this.#state = 'historyUnavailable';
          return;
        }
        const selected = context.access.open(run.runId, run.checkpoint);
        if (await context.bridge.identity(run.runId) !== selected.deviceProof ||
            run.total !== (selected.plan.sweepPasses == null ? 1 : 2)) throw new Error('Dreame run plan or physical device changed');
        if (this.#closed) return;
        const started = performance.now();
        const next = await this.#rpc(context, { ...dreameRunFence(run), operation: 'begin' });
        if (!next?.permit || next.state !== 'dispatching' || next.runId !== run.runId || next.stage !== run.stage ||
            next.owner !== context.node || next.epoch !== run.epoch || next.version !== run.version + 1 ||
            performance.now() - started > 2000) throw new Error('Dreame stage permit was not freshly confirmed');
        const link = { run: next.runId, epoch: next.epoch, stage: next.stage, permit: next.permit };
        this.#active = { link, generation: context.bridge.generation, until: performance.now() + 45000 };
        if (this.#closed) return;
        await context.bridge.grant(link, Date.now() + 5000);
        await context.bridge.stage(link, selected.plan);
      } catch {
        this.#state = 'waiting';
      }
    });
  }

  async #observe(context: Context, run: Run) {
    const active = this.#active;
    const link = active?.link;
    if (!link || active.generation !== context.bridge.generation || link.run !== run.runId ||
        link.epoch !== run.epoch || link.stage !== run.stage) return;
    const started = performance.now();
    const renewed = await this.#rpc(context, { ...dreameRunFence(run), operation: 'renew' });
    if (!renewed || renewed.state !== 'dispatching' || renewed.owner !== context.node ||
        renewed.runId !== link.run || renewed.epoch !== link.epoch || renewed.stage !== link.stage ||
        renewed.version !== run.version || performance.now() - started > 2000) return;
    if (this.#closed) return;
    await context.bridge.grant(link, Date.now() + 5000);
    const payload = await context.bridge.receipt();
    const receipt = payload === null ? null : jsonObject(payload);
    if (receipt) {
      const persisted = jsonObject(receipt.link);
      if (persisted.run === link.run && persisted.epoch === link.epoch && persisted.stage === link.stage && persisted.permit === link.permit) {
        active.until = Infinity;
        if (receipt.phase === 'completed' && proof(receipt.evidence)) {
          this.#run = await this.#rpc(context, { ...dreameRunFence(renewed), operation: 'witness', permit: link.permit, event: receipt.evidence });
          return;
        }
        if (receipt.phase === 'recovery') active.until = 0;
      }
    }
    if (performance.now() >= active.until) {
      await context.bridge.grant(null);
      this.#run = await this.#rpc(context, { ...dreameRunFence(renewed), operation: 'abandon', permit: link.permit });
      this.#active = null;
    }
  }

  async #read(context: Context) {
    const found = await this.#rpc(context, { operation: 'read' });
    this.#run = found ?? (this.#run && await this.#rpc(context, { operation: 'read', runId: this.#run.runId }));
    this.#state = this.#run?.state ?? 'ready';
    return this.#run;
  }

  #rpc(context: Context, transition: HistoryTransition) {
    return context.api.dreameHistoryRun(context.access.scope.device, transition).then(decode);
  }

  async #serial<T>(task: () => Promise<T>): Promise<T> {
    if (this.#closed || this.#work) throw new Error('Dreame history worker is busy');
    const work = this.#work = task();
    try { return await work; } finally { this.#work = null; }
  }

  async close() { this.#closed = true; await this.#work?.catch(() => {}); }
}
