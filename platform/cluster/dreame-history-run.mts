// Coordinates one L20 cleaning run across computers. This class owns the run state
// and decides when a stage may begin, be observed, recovered or closed. Protocol
// shapes, the engine port, manual admission, remote controls, stage evidence and
// ledger negotiation live in the dreame-run-* modules; none of them runs a loop.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { optional, write } from '../paths.mjs';
import { isUuid, jsonObject } from './control-plane.mts';
import { dreameRunFence } from './dreame-lan.mts';
import { RunControls } from './dreame-run-controls.mts';
import { StageEvidence } from './dreame-run-evidence.mts';
import { RunLedger } from './dreame-run-ledger.mts';
import { ManualAdmission } from './dreame-run-manual.mts';
import {
  checkedSnapshot,
  decodeLedger,
  mapHoldPlan,
  plan,
  planProgram,
  proof,
  queued,
  stageCount,
} from './dreame-run-protocol.mts';
import type { Context, HistoryTransition, Link, Pending, Plan, Role, Run } from './dreame-run-protocol.mts';
import { dreamePassPreset, dreameShortcut } from './dreame-sync.mts';
import type { DreameScope } from './dreame-sync.mts';

export { dreameRunEndpoint } from './dreame-run-endpoint.mts';
export { dreameRunAccess } from './dreame-run-protocol.mts';
export type { HistoryTransition, RunAccess } from './dreame-run-protocol.mts';

type View = Parameters<Context['bridge']['project']>;
// The app treats a view older than about 15 seconds as unknown, so a proven view is repeated well
// inside that time, and one failed request is not reported as a lost ledger before it.
export const viewRepeat = 4_000;
const viewGrace = 12_000;
type LocalAuthority = { scope: DreameScope; node: string; request: string; phase: 'reserving' | 'local' | 'releasing' };

export class DreameHistoryWorker {
  #role: Role | null = null;
  #run: Run | null = null;
  #active: { link: Link; engine: string; phase: string; until: number } | null = null;
  #health: { engine: string; until: number; stageIntent: boolean; mapHold: boolean } | null = null;
  #heartbeat: Promise<void> | null = null;
  #pulseAfter = 0;
  #wasIdle = false;
  // The last view of the ledger given to the local app: what it showed, when it was last known to be
  // true, and when the cloud should be asked again.
  #shown: { view: View; device: string; at: number } | null = null;
  #viewAfter = 0;
  #viewPause = 0;
  #viewStale = false;
  #failures = 0;
  #retryAfter = 0;
  #unavailable: { engine: string; at: number } | null = null;
  #manual: Promise<void> | null = null;
  #manualWatch: Promise<void> | null = null;
  #manualWatchRetryAt = 0;
  #remoteControl: Promise<void> | null = null;
  #view: Promise<void> | null = null;
  #pending: Pending | null = null;
  #roleChange: { target: Role | null } | null = null;
  #localAuthority: LocalAuthority | null = null;
  #last: string | null = null;
  #reviewed: string | null = null;
  #closedProbeAfter = 0;
  #activeRecoveryProbeAfter = 0;
  #localRecovery: string | null = null;
  // The local engine's reason for not starting a stage this computer owned. A
  // permanent reason ends the run once the stage is safely back in the queue.
  #refusal: { run: string; stage: number; reason: string; permanent: boolean } | null = null;
  #work: Promise<unknown> | null = null;
  #operator: Promise<unknown> | null = null;
  #closed = false;
  #state = 'disabled';
  #file: string;

  #admission = new ManualAdmission(
    () => this.#closed,
    (context, request, floor, draft) => this.#webStart(context, request, floor, draft),
  );
  #controls = new RunControls(() => this.#closed);
  #evidence = new StageEvidence(
    () => this.#closed,
    state => {
      this.#state = state;
    },
  );
  #ledger = new RunLedger((context, transition) => this.#rpc(context, transition));

  constructor(path: string) {
    this.#file = path;
  }

  async load() {
    try {
      const role = await optional(this.#file, null);
      const local = await optional(this.#file + '.local-authority', null);
      if (local !== null) {
        const { scope, node, request, phase } = jsonObject(local);
        const binding = jsonObject(scope);
        if (
          !isUuid(node) ||
          !isUuid(request) ||
          !isUuid(binding.home) ||
          !isUuid(binding.device) ||
          typeof binding.origin !== 'string' ||
          typeof binding.floor !== 'string' ||
          (phase !== 'reserving' && phase !== 'local' && phase !== 'releasing')
        )
          throw new Error('Invalid Dreame local authority state');
        this.#localAuthority = {
          scope: { origin: binding.origin, home: binding.home, device: binding.device, floor: binding.floor },
          node,
          request,
          phase,
        };
      }
      const change = await optional(this.#file + '.role-change', null);
      if (change !== null) {
        const { target } = jsonObject(change);
        if (target !== null && target !== 'controller' && target !== 'executor')
          throw new Error('Invalid Dreame role change');
        this.#roleChange = { target };
      }
      const queue = jsonObject(await optional(this.#file + '.queue', { pending: null, last: null }));
      this.#pending = queue.pending === null ? null : queued(queue.pending);
      if (queue.last !== null && !isUuid(queue.last)) throw new Error('Invalid Dreame run cursor');
      this.#last = queue.last;
      if (role === 'controller' || role === 'executor') {
        this.#role = role;
        this.#state = 'waiting';
      } else if (role !== null) this.#state = 'configurationError';
      if (this.#roleChange) this.#state = 'roleChangePending';
    } catch {
      this.#state = 'configurationError';
      this.#role = null;
      this.#roleChange = null;
    }
  }

  status() {
    const run = this.#run;
    const times = this.#admission.times();
    return {
      role: this.#role,
      state: this.#localAuthority?.phase ?? this.#state,
      pending: this.#pending?.id ?? null,
      ...(times.length
        ? { manualAdmission: { samples: times.length, rpcP95Ms: times[Math.ceil(times.length * 0.95) - 1] } }
        : {}),
      ...(this.#localRecovery ? { localRecovery: this.#localRecovery } : {}),
      ...(this.#refusal ? { stageRefused: this.#refusal } : {}),
      run: run && {
        id: run.runId,
        state: run.state,
        stage: run.stage,
        total: run.total,
        owner: run.owner,
        preferred: run.preferred,
        candidate: run.candidate,
        controlPaused: run.controlPaused,
        recoveryRecorded: run.recovery !== null,
        backupStopVerified: run.backupStopVerified,
        ...(run.mapHold ? { mapHold: true, mapHeld: run.mapHeld } : {}),
        ...(run.stopUnconfirmed ? { stopUnconfirmed: true } : {}),
        completionRecorded: run.pendingHistory !== null || run.observedEnd !== null,
        ...(run.stationCleaningEnd ? { cleaningCompleted: true, stationVerified: run.stationVerified } : {}),
        ...(run.stageWitness ? { stageWitnessRecorded: true } : {}),
      },
    };
  }

  async command(context: Context | null, action?: string, arg?: string, executor?: string, request?: string) {
    if (action === 'status' && arg === undefined && executor === undefined) return this.status();
    if (
      action === 'check' &&
      this.#localAuthority &&
      arg === undefined &&
      executor === undefined &&
      request === undefined
    )
      return { role: this.#role, state: this.#localAuthority.phase, cloudHandoff: false };
    if (action === 'check' && arg === undefined && executor === undefined && request === undefined)
      return this.#check(context);
    if (!context) throw new Error('An approved Dreame connection and replica binding are required');
    if (action === 'regular-plans' && arg === undefined && executor === undefined && request === undefined) {
      const plans = await context.bridge.regularPlans();
      if (!Array.isArray(plans)) throw new Error('Dreame plan list is unavailable');
      return plans
        .map(jsonObject)
        .map(({ id, name, sweepPasses, mopPasses }) => ({ id, name, sweepPasses, mopPasses }));
    }
    return this.#operatorCommand(async () => {
      if (
        action === 'execution' &&
        (arg === 'local' || arg === 'coordinated') &&
        executor === undefined &&
        request === undefined
      ) {
        await this.#changeExecutionAuthority(context, arg === 'local');
      } else if (this.#localAuthority) {
        throw new Error('Return Dreame to coordinated execution before using run commands');
      } else if (action === 'enable' && (arg === 'controller' || arg === 'executor') && executor === undefined) {
        await this.#changeRole(context, arg);
      } else if (action === 'disable' && arg === undefined && executor === undefined) {
        await this.#changeRole(context, null);
      } else if (
        this.#role &&
        !this.#roleChange &&
        (action === 'start' || action === 'start-regular') &&
        isUuid(arg) &&
        isUuid(executor)
      ) {
        if (request !== undefined && !isUuid(request)) throw new Error('Invalid Dreame request ID');
        await this.#start(context, arg, executor, request, action === 'start-regular');
      } else if (this.#role && action === 'cancel' && isUuid(arg) && executor === undefined) {
        const run = await this.#rpc(context, { operation: 'read', runId: arg });
        if (!run) throw new Error('Dreame coordinated run is unavailable');
        this.#run = await this.#rpc(context, { ...dreameRunFence(run), operation: 'cancel' });
        this.#state = 'cancelling';
      } else
        throw new Error(
          'Use status, check, enable controller|executor, disable, start SHORTCUT_UUID or start-regular PRESET_UUID with EXECUTOR_NODE_UUID [REQUEST_UUID], or cancel RUN_UUID',
        );
      return this.status();
    });
  }

  async #changeExecutionAuthority(context: Context, local: boolean) {
    if (!context.api.dreameSetLocalAuthority || this.#role !== 'executor' || this.#roleChange || this.#pending)
      throw new Error('Local execution requires an approved executor and a settled submission queue');
    const previous = this.#localAuthority;
    const { scope } = context.access;
    if (previous && (!isDeepStrictEqual(previous.scope, scope) || previous.node !== context.node))
      throw new Error('The Dreame authority belongs to a different binding');
    if (!local && !previous) return;
    const engine = jsonObject(await context.bridge.readiness());
    if (
      engine.localAuthorityProtocol !== 1 ||
      (local && engine.localExecution !== true && engine.localAuthorityReady !== true)
    )
      throw new Error('The Dreame engine needs the local execution upgrade and an idle robot');
    const next: LocalAuthority = {
      scope,
      node: context.node,
      request: previous?.request ?? randomUUID(),
      phase: local ? 'reserving' : 'releasing',
    };
    const save = async (value: LocalAuthority | null) => {
      await write(this.#file + '.local-authority', value);
      this.#localAuthority = value;
    };
    await save(next);
    if (local) {
      const reserved = await context.api
        .dreameSetLocalAuthority(scope.device, next.request, true)
        .catch(async error => {
          if (!previous && error instanceof Error && 'status' in error && error.status === 409) await save(null);
          throw error;
        });
      if (reserved !== true) throw new Error('Local execution was not reserved in the cloud');
      if (jsonObject(await context.bridge.setExecutionAuthority(true)).local !== true)
        throw new Error('The Dreame engine did not enable local execution');
      await save({ ...next, phase: 'local' });
    } else {
      // Reserve locally until the engine has re-armed and verified physical rest.
      if (jsonObject(await context.bridge.setExecutionAuthority(false)).local !== false)
        throw new Error('The Dreame engine is still accepting local writes');
      if ((await context.api.dreameSetLocalAuthority(scope.device, next.request, false)) !== false)
        throw new Error('The cloud did not release local authority');
      await save(null);
      this.#state = 'waiting';
    }
  }

  async #check(context: Context | null) {
    if (!context) return { role: this.#role, state: 'connectionOrBindingUnavailable' };
    const device = context.access.scope.device;
    const ledger = async () => {
      const started = performance.now();
      const run = await this.#rpc(context, { operation: 'read', event: 'native-hold-v1' });
      const readMs = Math.round(performance.now() - started);
      return run
        ? {
            state: 'active',
            readMs,
            run: {
              id: run.runId,
              state: run.state,
              version: run.version,
              stage: run.stage,
              total: run.total,
              owner: run.owner,
              candidate: run.candidate,
              recoveryPending: run.recovery !== null,
            },
          }
        : { state: 'idle', readMs };
    };
    const [cloud, engine, extended, hold] = await Promise.allSettled([
      ledger(),
      context.bridge.readiness(),
      context.api.dreameReadyExtendedExecutor(device),
      context.api.dreameMapHoldExecutor?.(device),
    ]);
    const local = engine.status === 'fulfilled' ? jsonObject(engine.value) : null;
    return {
      role: this.#role,
      floor: context.access.scope.floor,
      ledger: cloud.status === 'fulfilled' ? cloud.value : { state: 'unavailable' },
      localEngine: local
        ? {
            ready: local.ready === true,
            reason: typeof local.reason === 'string' ? local.reason : null,
            mapHoldProtocol: local.mapHoldProtocol === 1,
            backupStopReady: local.backupStop === true,
          }
        : { ready: false, reason: 'bridgeUnavailable' },
      executors: {
        coordinated: extended.status === 'fulfilled' ? (isUuid(extended.value) ? 'ready' : 'waiting') : 'unavailable',
        mapHold:
          hold.status === 'fulfilled' && hold.value !== undefined
            ? isUuid(hold.value)
              ? 'ready'
              : 'waiting'
            : 'unavailable',
      },
    };
  }

  async #operatorCommand<T>(task: () => Promise<T>): Promise<T> {
    if (this.#closed || this.#operator) throw new Error('Dreame history worker is busy');
    const command = (this.#operator = (async () => {
      await this.#work?.catch(() => {});
      return this.#serial(task);
    })());
    try {
      return await command;
    } finally {
      this.#operator = null;
    }
  }

  async #changeRole(context: Context, target: Role | null) {
    if (this.#pending) throw new Error('A Dreame submission still awaits confirmation');
    await this.#read(context);
    if ((await context.api.dreameActiveRun(context.access.scope.device)) !== null)
      throw new Error('A coordinated run is still active');
    const change = { target };
    if (!this.#roleChange || this.#roleChange.target !== target) await write(this.#file + '.role-change', change);
    this.#roleChange = change;
    this.#state = 'roleChangePending';
    const receipt = jsonObject(await (target ? context.bridge.arm() : context.bridge.disarm()));
    if (receipt.armed !== (target !== null)) throw new Error('Dreame engine did not confirm the role change');
    await write(this.#file, target);
    await write(this.#file + '.role-change', null);
    this.#role = target;
    this.#roleChange = null;
    this.#state = target ? 'waiting' : 'disabled';
  }

  async #saveQueue(pending: Pending | null, last: string | null) {
    await write(this.#file + '.queue', { pending, last });
    this.#pending = pending;
    this.#last = last;
  }

  async #start(context: Context, shortcut: string, executor: string, request: string | undefined, regular: boolean) {
    if (this.#pending) {
      if (
        this.#pending.mapHold ||
        this.#pending.shortcut !== shortcut ||
        this.#pending.executor !== executor ||
        this.#pending.regular !== regular ||
        (request !== undefined && request !== this.#pending.id)
      )
        throw new Error('A Dreame submission still awaits confirmation');
    } else {
      const id = request ?? randomUUID();
      const existing = request ? await this.#rpc(context, { operation: 'read', runId: id }) : null;
      if (existing) {
        const original = context.access.open(id, existing.checkpoint).plan;
        if (
          original.format === 4 ||
          existing.preferred !== executor ||
          original.id !== shortcut ||
          (original.format !== 2) !== regular
        )
          throw new Error('Dreame request ID was already used for another plan');
        await this.#saveQueue(null, id);
        this.#run = existing;
        this.#state = existing.state;
        return;
      }
      if (regular && !(await context.api.dreameRegularRoomsAvailable(context.access.scope.device)))
        throw new Error('The Dreame coordinator needs the regular room migration');
      const saved = await (regular ? context.bridge.regularPlans() : context.bridge.plans());
      if (!Array.isArray(saved)) throw new Error('Dreame plan list is unavailable');
      let chosen = saved.find(row => jsonObject(row).id === shortcut);
      if (regular) {
        const preset = dreamePassPreset(chosen, shortcut);
        if (preset.mode !== 'sweepThenMop' || jsonObject(preset.target).scope !== 'rooms') {
          if (!(await context.api.dreameExtendedExecutor(context.access.scope.device)))
            throw new Error('The Dreame coordinator needs an extended executor');
          chosen = { ...preset, format: 3 };
        }
      }
      const selected = plan({ plan: chosen, deviceProof: await context.bridge.identity(id) });
      await this.#queuePlan(context, id, executor, selected);
    }
    await this.#submit(context);
  }

  async #queuePlan(context: Context, id: string, executor: string, selected: Plan) {
    const payload = selected.plan;
    await this.#saveQueue(
      {
        id,
        shortcut: payload.format === 4 ? payload.shortcut.id : payload.id,
        executor,
        scope: context.access.scope,
        regular: payload.format === 1 || payload.format === 3,
        extended: payload.format === 3,
        mapHold: payload.format === 4,
        total: stageCount(selected.plan),
        checkpoint: context.access.seal(id, selected),
      },
      id,
    );
  }

  async #webStart(context: Context, request: string, floor: unknown, draft: unknown) {
    if (floor !== context.access.scope.floor || this.#roleChange || !this.#role) return null;
    const payload = jsonObject(draft);
    const parsed =
      payload.format === 4
        ? mapHoldPlan(payload)
        : payload.format === 2 && isUuid(payload.id)
          ? dreameShortcut(payload, payload.id)
          : dreamePassPreset(payload, request, true);
    if (parsed.format === 4 && parsed.release && !parsed.native) return null;
    return this.#operatorCommand(async () => {
      const prior = await this.#rpc(context, { operation: 'read', runId: request });
      if (prior) {
        const original = context.access.open(request, prior.checkpoint).plan;
        return isDeepStrictEqual(original, parsed) ? 'submitted' : null;
      }
      if (this.#pending && this.#pending.id !== request) return null;
      if (!this.#pending) {
        const device = context.access.scope.device;
        const executor =
          payload.format === 4
            ? await context.api.dreameMapHoldExecutor?.(device)
            : payload.area != null
              ? (await this.#ledger.areaCapability(context)).ready
              : await context.api.dreameReadyExtendedExecutor(device);
        if (!executor) return null;
        const active = await this.#read(context);
        if (active && !['complete', 'cancelled'].includes(active.state)) return null;
        const selected = plan({ plan: parsed, deviceProof: await context.bridge.identity(request) });
        const pending = await context.bridge.pendingManual();
        if (pending === null || jsonObject(pending).request !== request) return null;
        await this.#queuePlan(context, request, executor, selected);
      } else if (!isDeepStrictEqual(context.access.open(request, this.#pending.checkpoint).plan, parsed)) return null;
      try {
        await this.#submit(context);
        return 'submitted';
      } catch (error) {
        if (
          error &&
          typeof error === 'object' &&
          'status' in error &&
          [400, 403, 409, 422].includes(Number(error.status))
        ) {
          await this.#saveQueue(null, this.#last);
          return null;
        }
        return 'unknown';
      }
    });
  }

  async #submit(context: Context) {
    const entry = this.#pending;
    if (!entry) return;
    if (!isDeepStrictEqual(entry.scope, context.access.scope))
      throw new Error('Pending Dreame run targets another binding');
    this.#state = 'submissionPending';
    // Keep the same server request ID and ciphertext after a lost response.
    // A read also resolves completed runs that no longer have the active slot.
    const prior = await this.#rpc(context, { operation: 'read', runId: entry.id });
    const plan = context.access.open(entry.id, entry.checkpoint).plan;
    const intent = plan?.format === 4 ? plan.native : undefined;
    if (!prior && plan?.format === 4 && plan.release && (!intent || intent.expires <= Date.now())) {
      await this.#saveQueue(null, this.#last);
      throw Object.assign(Error('Expired shortcut consent'), { status: 409 });
    }
    const operation = intent
      ? 'prepare_shortcut_hold'
      : entry.mapHold
        ? 'prepare_hold'
        : plan.format === 3 && plan.area
          ? 'prepare_regular_area'
          : entry.extended
            ? 'prepare_regular_plan'
            : entry.regular
              ? 'prepare_regular_rooms'
              : 'prepare';
    const result =
      prior ??
      (await this.#rpc(context, {
        operation,
        runId: entry.id,
        executor: entry.executor,
        total: entry.total,
        checkpoint: entry.checkpoint,
        ...(intent ? { permit: intent.request } : {}),
      }));
    if (
      !result ||
      result.runId !== entry.id ||
      result.preferred !== entry.executor ||
      result.total !== entry.total ||
      !isDeepStrictEqual(result.checkpoint, entry.checkpoint)
    ) {
      throw new Error('Dreame submission has not been confirmed');
    }
    await this.#saveQueue(null, entry.id);
    this.#run = result;
    this.#state = result.state === 'ready' ? 'queued' : result.state;
  }

  tick(context: Context | null) {
    if ((!this.#role && !this.#roleChange) || this.#localAuthority || this.#closed) return;
    if (this.#roleChange) {
      if (!context || this.#work || this.#operator) return;
      const target = this.#roleChange.target;
      return this.#serial(() => this.#changeRole(context, target)).catch(() => {
        this.#state = 'roleChangePending';
      });
    }
    if (!context) {
      this.#state = this.#pending ? 'submissionPending' : 'waiting';
      this.#health = null;
      this.#shown = null;
      return;
    }
    // Idle means the cloud says the ledger is unchanged and this computer has no run to drive.
    const idle =
      context.quiet?.() === true &&
      !this.#pending &&
      !this.#operator &&
      (!this.#run || ['complete', 'cancelled'].includes(this.#run.state));
    if (this.#wasIdle && !idle) this.#viewAfter = 0;
    this.#wasIdle = idle;
    // With no run to drive, an unreachable cloud is asked again at a growing interval. A run in play
    // is never slowed down, and a person's command is still served below.
    const settled =
      !this.#pending && !this.#operator && (!this.#run || ['complete', 'cancelled'].includes(this.#run.state));
    const waiting = settled && performance.now() < this.#retryAfter;
    if (typeof context.bridge.project === 'function' && !this.#view) this.#refreshView(context, idle, waiting);
    this.#serviceManual(context);
    if (
      this.#role === 'executor' &&
      this.#run?.state === 'dispatching' &&
      this.#run.owner === context.node &&
      !this.#remoteControl
    ) {
      this.#remoteControl = this.#controls
        .deliver(context, this.#run)
        .catch(() => {})
        .finally(() => {
          this.#remoteControl = null;
        });
    }
    if (
      this.#role === 'executor' &&
      !this.#heartbeat &&
      !waiting &&
      (!idle || !this.#health || performance.now() >= this.#pulseAfter)
    ) {
      this.#heartbeat = this.#pulse(context, idle)
        .catch(() => {
          this.#health = null;
        })
        .finally(() => {
          this.#heartbeat = null;
          this.#pulseAfter = performance.now() + (idle ? 5000 : 0);
        });
    }
    if (this.#work || this.#operator || waiting) return this.#heartbeat;
    return this.#serial(async () => {
      try {
        if (this.#pending) await this.#submit(context);
        if (this.#role === 'executor' && !this.#health) await this.#heartbeat;
        const run = idle ? this.#run : await this.#read(context);
        if (!run || ['complete', 'cancelled'].includes(run.state)) {
          await this.#reconcileClosed(context, run);
          return;
        }
        await this.#reconcileClosed(context, run);
        if (this.#role !== 'executor') return;
        const selected = context.access.open(run.runId, run.checkpoint);
        if ((selected.plan.format === 4) !== run.mapHold) throw new Error('Dreame map hold format changed');
        if (
          run.mapHold &&
          run.state !== 'cancel_review' &&
          selected.plan.format === 4 &&
          selected.plan.native &&
          run.shortcut &&
          run.shortcut.admitted === null &&
          Date.parse(run.serverNow) >= selected.plan.native.expires
        ) {
          // The database checks its own consent deadline and locks the run
          // against concurrent admission before converting it to cancellation.
          await this.#rpc(context, { ...dreameRunFence(run), operation: 'expire_shortcut_hold' });
          return;
        }
        if (run.mapHeld && run.state !== 'cancel_review') return;
        if (!run.mapHold && run.state === 'cancel_review' && run.recovery !== null) {
          this.#active = null;
          await this.#controls.stopCancelledStage(context, run, selected).catch(() => {});
        }
        if (
          !run.mapHold &&
          run.state === 'review' &&
          run.recovery !== null &&
          !run.pendingHistory &&
          run.dispatcher === context.node
        ) {
          const value = await context.bridge.receipt();
          if (value !== null) {
            const receipt = jsonObject(value);
            const link = jsonObject(receipt.link);
            const restored = receipt.phase === 'completed';
            const event = restored ? receipt.evidence : receipt.observedEnd;
            const engine = this.#readyEngine();
            if (
              run.stationProgressProtocol &&
              proof(receipt.stationCleaningEnd) &&
              (receipt.stationVerified === true || !run.stationCleaningEnd) &&
              !run.stationVerified &&
              link.run === run.runId &&
              link.stage === run.stage &&
              isUuid(link.permit) &&
              engine &&
              (await context.bridge.identity(run.runId)) === selected.deviceProof &&
              (await this.#evidence.recordStation(
                context,
                run,
                link.permit,
                engine,
                receipt.stationCleaningEnd,
                receipt.stationVerified === true,
              ))
            )
              return;
            if (
              (restored || !run.observedEnd) &&
              proof(event) &&
              link.run === run.runId &&
              link.stage === run.stage &&
              isUuid(link.permit) &&
              (await context.bridge.identity(run.runId)) === selected.deviceProof
            ) {
              this.#run = await this.#rpc(context, {
                ...dreameRunFence(run),
                operation: restored ? 'late_witness' : 'observe_late_completion',
                permit: link.permit,
                event,
                ...(restored && selected.plan.format === 3 && selected.plan.area && isUuid(receipt.nextMapSignature)
                  ? { mapSignature: receipt.nextMapSignature }
                  : {}),
              });
              return;
            }
          }
        }
        if (
          !run.mapHold &&
          run.state === 'review' &&
          run.recovery &&
          this.#reviewed !== run.runId + ':' + run.version
        ) {
          if ((await context.bridge.identity(run.runId)) === selected.deviceProof) {
            const recovery = context.access.openRecovery(run.runId, run.stage, run.recovery);
            const observation = jsonObject(await context.bridge.classify(recovery.snapshot)).position;
            if (observation === 'original' || observation === 'temporary' || observation === 'conflict') {
              this.#reviewed = run.runId + ':' + run.version;
              this.#state = 'reviewMap' + observation[0]!.toUpperCase() + observation.slice(1);
            }
          }
        }
        const engine = this.#readyEngine();
        const review = run.state === 'review' || run.state === 'cancel_review';
        const unstarted = review && run.recovery === null && run.dispatcher !== null;
        const recoverable =
          run.recovery !== null &&
          (run.state === 'cancel_review' || (run.state === 'review' && run.observedEnd !== null));
        const adoptHold = run.mapHold && run.state === 'review' && run.recovery !== null;
        const expired = Date.parse(run.leaseUntil) <= Date.parse(run.serverNow);
        const canObserve =
          run.stageObservationProtocol &&
          run.recovery !== null &&
          run.stageWitness !== null &&
          run.stageIntent !== null &&
          !run.observedEnd &&
          !run.pendingHistory &&
          (run.state === 'review' || (run.state === 'dispatching' && expired));
        if (
          canObserve &&
          (!engine || !expired) &&
          (await this.#evidence.observeSuccessor(context, run, selected, engine).catch(() => false))
        )
          return;
        if (!engine || (run.mapHold && !this.#health?.mapHold)) return;
        if (expired) {
          if (
            run.candidate === context.node &&
            (!review || unstarted || run.pendingHistory !== null || recoverable || canObserve || adoptHold)
          ) {
            this.#run = await this.#rpc(context, { ...dreameRunFence(run), operation: 'claim' });
          }
          this.#active = null;
          return;
        }
        if (run.owner !== context.node) return;
        if (adoptHold) {
          await this.#confirmHold(context, run, selected, engine);
          return;
        }
        if (unstarted) {
          if ((await context.bridge.identity(run.runId)) !== selected.deviceProof) return;
          const requeued = await this.#rpc(context, { ...dreameRunFence(run), operation: 'requeue_unstarted' });
          this.#run = requeued;
          // The engine refused this stage for a reason no retry can change, and it never
          // reached the robot. Ending the run tells every screen instead of retrying forever.
          const refused = this.#refusal;
          if (
            refused?.permanent &&
            requeued?.state === 'ready' &&
            requeued.runId === refused.run &&
            requeued.stage === refused.stage
          )
            this.#run = await this.#rpc(context, { ...dreameRunFence(requeued), operation: 'cancel' });
          return;
        }
        if (recoverable && (run.state === 'cancel_review' || !run.pendingHistory)) {
          await this.#cleanup(context, run, selected);
          return;
        }
        if (run.state === 'cancel_review') return;
        if (run.pendingHistory) {
          if (
            (await context.bridge.identity(run.runId)) === selected.deviceProof &&
            (await context.bridge.verify(run.runId, run.pendingHistory))
          ) {
            this.#run = await this.#rpc(context, {
              ...dreameRunFence(run),
              operation: 'confirm',
              event: run.pendingHistory,
            });
            this.#active = null;
          }
          return;
        }
        if (run.state === 'dispatching') {
          await this.#observe(context, run, selected);
          return;
        }
        if (run.state !== 'ready' || run.controlPaused) return;
        if (run.stageIntentProtocol && !this.#health?.stageIntent) {
          this.#state = 'engineUpgradeRequired';
          return;
        }
        if (run.lastHistory && !(await context.bridge.verify(run.runId, run.lastHistory))) {
          this.#state = 'historyUnavailable';
          return;
        }
        if (
          (await context.bridge.identity(run.runId)) !== selected.deviceProof ||
          run.total !== stageCount(selected.plan)
        )
          throw new Error('Dreame run plan or physical device changed');
        if (this.#closed) return;
        if (run.boundarySuccessor) {
          this.#run = await this.#rpc(context, { ...dreameRunFence(run), operation: 'release' });
          return;
        }
        const started = performance.now();
        const next = await this.#rpc(context, { ...dreameRunFence(run), operation: 'begin' });
        if (
          !next?.permit ||
          next.state !== 'dispatching' ||
          next.runId !== run.runId ||
          next.stage !== run.stage ||
          next.owner !== context.node ||
          next.epoch !== run.epoch ||
          next.version !== run.version + 1 ||
          performance.now() - started > 2000
        )
          throw new Error('Dreame stage permit was not freshly confirmed');
        this.#run = next;
        this.#refusal = null;
        const link = { run: next.runId, epoch: next.epoch, stage: next.stage, permit: next.permit };
        this.#active = { link, engine, phase: 'awaitingSnapshot', until: performance.now() + 55000 };
        if (this.#closed) return;
        await this.#grant(context, next, link, started);
        await context.bridge.stage(
          link,
          selected.plan,
          selected.plan.format === 3 && selected.plan.area ? (run.previousMapSignature ?? undefined) : undefined,
        );
      } catch {
        this.#state = this.#pending ? 'submissionPending' : 'waiting';
      }
    });
  }

  #readyEngine() {
    return this.#health && this.#health.until > performance.now() ? this.#health.engine : null;
  }

  wakeManual(resolve: () => Context | null) {
    if (
      !this.#role ||
      this.#roleChange ||
      this.#localAuthority ||
      this.#closed ||
      this.#manual ||
      this.#manualWatch ||
      performance.now() < this.#manualWatchRetryAt
    )
      return;
    const context = resolve();
    if (!context?.bridge.waitManual) return;
    this.#manualWatch = context.bridge
      .waitManual()
      .then(reply => {
        const current = resolve();
        if (
          current &&
          jsonObject(reply).wake === true &&
          current.bridge.generation === context.bridge.generation &&
          isDeepStrictEqual(current.access.scope, context.access.scope) &&
          current.node === context.node
        ) {
          this.#serviceManual(current);
        }
      })
      .catch(() => {
        this.#manualWatchRetryAt = performance.now() + 3000;
      })
      .finally(() => {
        this.#manualWatch = null;
      });
  }

  #serviceManual(context: Context) {
    if (!this.#role || this.#roleChange || this.#localAuthority || this.#closed || this.#manual) return;
    this.#manual = this.#admission
      .authorize(context)
      .catch(() => {})
      .finally(() => {
        this.#manual = null;
      });
  }

  async #pulse(context: Context, idle = false) {
    const status = jsonObject(await context.bridge.readiness());
    const engine = status.engine;
    if (!isUuid(engine)) throw new Error('Dreame recovery bridge is unavailable');
    if (status.ready !== true) {
      this.#health = null;
      // Reporting "unavailable" deletes this computer's readiness row, and a missing row already
      // means unavailable, so repeating it every few seconds changes nothing.
      const known = this.#unavailable;
      if (known && known.engine === engine && performance.now() - known.at < 60_000) return;
      await this.#rpc(context, { operation: 'unavailable', generation: engine });
      this.#unavailable = { engine, at: performance.now() };
      return;
    }
    const returned = this.#unavailable !== null;
    this.#unavailable = null;
    const canExecuteExtended = status.regularPlans === true && (await this.#ledger.supportsExtendedPlans(context));
    const mapHold =
      status.mapHoldProtocol === 1 &&
      canExecuteExtended &&
      status.stopDispatch === 2 &&
      (await this.#ledger.supports(context, 'mapHold'));
    const guarded = mapHold && status.shortcutProtocol === 2 && (await this.#ledger.supports(context, 'shortcut'));
    const area = guarded && status.regularAreaProtocol === 1 && (await this.#ledger.supports(context, 'area'));
    const event = area
      ? 'area-plan-v1'
      : guarded
        ? 'shortcut-v2'
        : mapHold
          ? 'regular-plan-map-hold-v1'
          : canExecuteExtended
            ? status.stopDispatch === 2
              ? 'regular-plan-stop-v2'
              : 'regular-plan-v1'
            : status.regularRooms === true
              ? 'regular-rooms-v1'
              : undefined;
    await this.#rpc(context, { operation: 'presence', generation: engine, ...(event ? { event } : {}) });
    // The app here was last told that no computer is ready, and would otherwise hear of the change
    // only at the next slow read, up to half a minute after the robot became free.
    if (returned) this.#viewStale = true;
    this.#health = {
      engine,
      until: performance.now() + (idle ? 8500 : 6500),
      stageIntent: status.stageIntentProtocol === 1,
      mapHold,
    };
    const run = this.#run;
    const active = this.#active;
    if (
      !run ||
      this.#closed ||
      run.owner !== context.node ||
      run.generation !== engine ||
      (run.mapHold && (!mapHold || (run.mapHeld && run.state !== 'cancel_review'))) ||
      (run.state === 'dispatching' &&
        (!active ||
          active.engine !== engine ||
          active.link.run !== run.runId ||
          active.link.epoch !== run.epoch ||
          active.link.stage !== run.stage)) ||
      (run.state !== 'ready' &&
        run.state !== 'dispatching' &&
        !(['review', 'cancel_review'].includes(run.state) && (run.pendingHistory || run.recovery)))
    )
      return;
    const started = performance.now();
    const renewed = await this.#rpc(context, { ...dreameRunFence(run), operation: 'renew' }).catch(() => null);
    if (
      !renewed ||
      this.#closed ||
      renewed.owner !== context.node ||
      renewed.runId !== run.runId ||
      renewed.epoch !== run.epoch ||
      renewed.stage !== run.stage ||
      renewed.version !== run.version ||
      renewed.state !== run.state ||
      this.#readyEngine() !== engine
    )
      return;
    if (active && run.state === 'dispatching' && this.#run?.version === run.version && this.#run?.state === run.state)
      await this.#grant(context, renewed, active.link, started);
  }

  async #grant(context: Context, run: Run, link: Link, sent: number) {
    const remaining = Math.min(
      5000,
      Date.parse(run.leaseUntil) - Date.parse(run.serverNow) - (performance.now() - sent) - 1000,
    );
    if (remaining < 1500 || this.#closed || run.generation !== this.#readyEngine())
      throw new Error('Dreame cloud lease expired');
    await context.bridge.grant(link, Date.now() + Math.floor(remaining));
  }

  async #observe(context: Context, run: Run, selected: Plan) {
    const engine = this.#readyEngine();
    if (!engine || run.generation !== engine || run.dispatcher !== context.node) return;
    const payload = await context.bridge.receipt();
    const receipt = payload === null ? null : jsonObject(payload);
    const saved = receipt ? jsonObject(receipt.link) : null;
    const same =
      saved &&
      saved.run === run.runId &&
      saved.epoch === run.epoch &&
      saved.stage === run.stage &&
      isUuid(saved.permit);
    if (same && typeof receipt?.phase === 'string') {
      const phase = receipt.phase;
      if (!this.#active || this.#active.link.permit !== saved.permit || this.#active.phase !== phase) {
        const duration = phase === 'sweeping' || phase === 'mopping' ? 4 * 3600000 + 120000 : 240000;
        this.#active = {
          link: { run: run.runId, epoch: run.epoch, stage: run.stage, permit: saved.permit as string },
          engine,
          phase,
          until: performance.now() + duration,
        };
      }
    }
    const active = this.#active;
    if (
      !active ||
      active.engine !== engine ||
      active.link.run !== run.runId ||
      active.link.epoch !== run.epoch ||
      active.link.stage !== run.stage
    )
      return;
    const link = active.link;
    const move = dreameRunFence(run);
    if (!same && (await this.#refused(context, link)) && this.#refusal?.permanent && !this.#closed) {
      // Nothing reached the robot. Return the stage to the queue now; the next tick ends the run.
      await context.bridge.grant(null);
      this.#run = await this.#rpc(context, { ...move, operation: 'abandon', permit: link.permit });
      this.#active = null;
      return;
    }
    if (same && receipt?.phase === 'checkpoint' && !this.#closed && performance.now() < active.until) {
      const snapshot = checkedSnapshot(
        { snapshot: receipt.snapshot, digest: receipt.snapshotProof },
        run.runId,
        run.stage,
        context.access.scope.floor,
      );
      if ((snapshot.snapshot.mapOnly === true) !== run.mapHold) throw new Error('Dreame map hold checkpoint changed');
      if (!run.recovery) {
        this.#run = await this.#rpc(context, {
          ...move,
          operation: 'checkpoint',
          permit: link.permit,
          recovery: context.access.sealRecovery(run.runId, run.stage, snapshot),
        });
      } else {
        const persisted = context.access.openRecovery(run.runId, run.stage, run.recovery);
        if (!isDeepStrictEqual(persisted, snapshot)) throw new Error('Dreame recovery checkpoint changed');
        await context.bridge.commit(link, selected.plan, persisted.digest, !run.mapHold && run.stageIntentProtocol);
      }
      return;
    }
    if (same && receipt && run.mapHold) {
      if (receipt.phase === 'held' && performance.now() < active.until) {
        await this.#confirmHold(context, run, selected, engine);
        return;
      }
      if (receipt.phase === 'recovery') active.until = 0;
    } else if (same && receipt) {
      if (run.stageIntentProtocol && receipt.stageIntent != null && !this.#closed && performance.now() < active.until) {
        const stageIntent = jsonObject(receipt.stageIntent);
        const intentProof = receipt.stageIntentProof;
        const history = stageIntent.historyBefore;
        if (
          !proof(intentProof) ||
          stageIntent.commandId !== link.permit ||
          !Number.isSafeInteger(stageIntent.sentAtSecs) ||
          !Array.isArray(history) ||
          history.length > 20 ||
          !history.every(proof)
        )
          throw new Error('Invalid local Dreame stage intent');
        const recovery = run.recovery && context.access.openRecovery(run.runId, run.stage, run.recovery);
        if (!recovery) throw new Error('Dreame stage intent has no recovery checkpoint');
        const intent = { format: 1, link, stageIntent, snapshotProof: recovery.digest };
        if (!run.stageIntent) {
          await context.api.dreameRecordStageIntent(
            context.access.scope.device,
            move,
            link.permit,
            engine,
            intentProof,
            context.access.sealStageIntent(run.runId, run.stage, intent),
          );
        } else {
          if (
            run.stageIntentDigest !== intentProof ||
            !isDeepStrictEqual(context.access.openStageIntent(run.runId, run.stage, run.stageIntent), intent)
          )
            throw new Error('Shared Dreame stage intent changed');
          const now = performance.now();
          const renewed = await this.#rpc(context, { ...move, operation: 'renew' });
          if (
            !renewed ||
            renewed.state !== 'dispatching' ||
            renewed.owner !== context.node ||
            renewed.generation !== engine ||
            renewed.version !== run.version ||
            renewed.stage !== run.stage ||
            renewed.epoch !== run.epoch ||
            this.#closed
          )
            return;
          const budget = Math.floor(
            Math.min(
              5000,
              Date.parse(renewed.leaseUntil) - Date.parse(renewed.serverNow) - (performance.now() - now) - 1000,
            ),
          );
          if (budget >= 1500) await context.bridge.grant(link, Date.now() + budget, intentProof);
        }
      }
      const event = receipt.phase === 'completed' ? receipt.evidence : receipt.observedEnd;
      if (
        (!proof(event) || (run.stationProgressProtocol && proof(receipt.stationCleaningEnd))) &&
        run.stageObservationProtocol &&
        !run.stageWitness &&
        run.stageIntentDigest &&
        receipt.stageWitness != null
      ) {
        const witness = jsonObject(receipt.stageWitness);
        if (
          witness.intentProof !== run.stageIntentDigest ||
          !Number.isSafeInteger(witness.seenAtSecs) ||
          typeof witness.stationRequired !== 'boolean'
        )
          throw new Error('Invalid Dreame stage witness');
        await context.api.dreameStageObservation(
          context.access.scope.device,
          move,
          link.permit,
          engine,
          run.stageIntentDigest,
          {
            witness: context.access.sealStageWitness(run.runId, run.stage, { format: 1, link, witness }),
            stationRequired: witness.stationRequired,
          },
        );
        if (witness.stationRequired && run.stationProgressProtocol) return;
      }
      if (
        await this.#evidence.recordStation(
          context,
          run,
          link.permit,
          engine,
          receipt.stationCleaningEnd,
          receipt.stationVerified === true,
        )
      )
        return;
      if (proof(event) && !run.observedEnd) {
        this.#run = await this.#rpc(context, { ...move, operation: 'observe_completion', permit: link.permit, event });
        return;
      }
      if (receipt.phase === 'completed' && proof(event) && run.observedEnd === event) {
        this.#run = await this.#rpc(context, {
          ...move,
          operation: 'witness',
          permit: link.permit,
          event,
          ...(selected.plan.format === 3 && selected.plan.area && isUuid(receipt.nextMapSignature)
            ? { mapSignature: receipt.nextMapSignature }
            : {}),
        });
        return;
      }
      if (receipt.phase === 'recovery') active.until = 0;
    }
    if (performance.now() >= active.until) {
      await context.bridge.grant(null);
      this.#run = await this.#rpc(context, { ...move, operation: 'abandon', permit: link.permit });
      this.#active = null;
    }
  }

  // Whether the local engine refused to start exactly this stage attempt. An engine
  // without the refusal endpoint, or any failed read, counts as no refusal, which
  // keeps the earlier behaviour: the stage is abandoned when its window ends.
  async #refused(context: Context, link: Link) {
    let refusal: Record<string, unknown>;
    let refusedLink: Record<string, unknown>;
    try {
      const value = await context.bridge.refusal?.();
      if (value === null || value === undefined) return false;
      refusal = jsonObject(value);
      refusedLink = jsonObject(refusal.link);
    } catch {
      return false;
    }
    if (
      refusedLink.run !== link.run ||
      refusedLink.epoch !== link.epoch ||
      refusedLink.stage !== link.stage ||
      refusedLink.permit !== link.permit ||
      typeof refusal.reason !== 'string' ||
      !/^[A-Za-z]{1,40}$/.test(refusal.reason)
    )
      return false;
    this.#refusal = { run: link.run, stage: link.stage, reason: refusal.reason, permanent: refusal.permanent === true };
    return true;
  }

  async #confirmHold(context: Context, run: Run, selected: Plan, engine: string) {
    if (this.#closed || !run.recovery || (await context.bridge.identity(run.runId)) !== selected.deviceProof) return;
    const recovery = context.access.openRecovery(run.runId, run.stage, run.recovery);
    if (recovery.snapshot.mapOnly !== true) throw new Error('Missing Dreame map hold recovery proof');
    const position = jsonObject(await context.bridge.classify(recovery.snapshot)).position;
    if (position !== 'temporary') {
      this.#state = position === 'conflict' ? 'reviewMapConflict' : 'reviewMapOriginal';
      return;
    }
    const { permit } = jsonObject(recovery.snapshot.link);
    if (this.#closed || !isUuid(permit)) return;
    const held = await this.#rpc(context, {
      ...dreameRunFence(run),
      operation: 'confirm_hold',
      permit,
      generation: engine,
    });
    if (held?.mapHeld) {
      this.#run = held;
      this.#active = null;
      await context.bridge.grant(null).catch(() => {});
    }
  }

  #shortcutGuard(run: Run, selected: Plan) {
    const saved = selected.plan;
    if (
      saved.format !== 4 ||
      !saved.release ||
      !saved.native ||
      !run.shortcut ||
      saved.native.request !== run.shortcut.request
    )
      return null;
    return { ...run.shortcut, stages: saved.native.stages };
  }

  async #cleanup(context: Context, run: Run, selected: Plan) {
    if (!run.recovery || this.#closed || (await context.bridge.identity(run.runId)) !== selected.deviceProof) return;
    const event = run.state === 'cancel_review' ? undefined : (run.observedEnd ?? undefined);
    if (run.state !== 'cancel_review' && (!event || !(await context.bridge.verify(run.runId, event)))) return;
    const snapshot = context.access.openRecovery(run.runId, run.stage, run.recovery);
    if ((snapshot.snapshot.mapOnly === true) !== run.mapHold) throw new Error('Dreame cleanup snapshot changed');
    const guarded = selected.plan.format === 4 && selected.plan.release;
    const guard = this.#shortcutGuard(run, selected);
    if (guarded && !guard) {
      this.#state = 'reviewShortcutEvidence';
      return;
    }
    const move = dreameRunFence(run);
    const output = guarded ? { event: 'shortcut-cleanup-v2' } : event ? { event } : {};
    const started = performance.now();
    const permitted = await this.#rpc(context, { ...move, ...output, operation: 'cleanup' }).catch(error => {
      if (typeof error === 'object' && error !== null && 'status' in error && error.status === 400) return null;
      throw error;
    });
    if (
      !permitted?.cleanupPermit ||
      !permitted.cleanupUntil ||
      permitted.runId !== run.runId ||
      permitted.epoch !== run.epoch ||
      permitted.version !== run.version ||
      permitted.stage !== run.stage ||
      permitted.owner !== context.node ||
      this.#closed
    )
      return;
    const budget = Math.floor(
      Date.parse(permitted.cleanupUntil) - Date.parse(permitted.serverNow) - (performance.now() - started) - 500,
    );
    if (budget < 1500 || budget > 9000) return;
    const result = jsonObject(
      await context.bridge.cleanup(
        snapshot.snapshot,
        permitted.cleanupPermit,
        Date.now() + budget,
        guard,
        run.generation,
      ),
    );
    if (result.state !== 'restored') {
      const reason = new Map([
        ['shortcutPending', 'reviewShortcutEvidence'],
        ['settingsPending', 'customizationRecoveryPending'],
        ['conflict', 'reviewMapConflict'],
        ['permitExpired', 'cleanupPermitExpired'],
        ['idleUnconfirmed', 'cleanupIdleUnconfirmed'],
        ['mapReadPending', 'cleanupMapReadPending'],
        ['writeUnconfirmed', 'cleanupWriteUnconfirmed'],
      ]);
      this.#state =
        typeof result.state === 'string' ? (reason.get(result.state) ?? 'cleanupPending') : 'cleanupPending';
      return;
    }
    this.#run = await this.#rpc(context, {
      ...move,
      ...output,
      operation: 'cleanup_done',
      permit: permitted.cleanupPermit,
      ...(selected.plan.format === 3 && selected.plan.area && isUuid(result.nextMapSignature)
        ? { mapSignature: result.nextMapSignature }
        : {}),
    });
  }

  // Keeps the local app's view of the ledger truthful and steady. The cloud is asked every turn while
  // a run is in play. When nothing is happening the head proves the last answer is still right, so
  // that answer is repeated to the app over loopback and the cloud is asked only now and then.
  #refreshView(context: Context, idle: boolean, waiting: boolean) {
    const now = performance.now();
    const shown = this.#shown?.device === context.access.scope.device ? this.#shown : null;
    const lost = async () => {
      if ((!this.#shown || performance.now() - this.#shown.at > viewGrace) && !this.#closed && !this.#roleChange)
        await context.bridge.projectUnknown?.().catch(() => {});
    };
    const track = (work: Promise<unknown>) => {
      this.#view = work
        .then(() => {})
        .catch(() => {})
        .finally(() => {
          this.#view = null;
        });
    };
    if (idle && shown && now < this.#viewAfter && !this.#viewStale) {
      if (now - shown.at < viewRepeat) return;
      track(
        context.bridge.project(...shown.view).then(() => {
          if (this.#shown === shown) shown.at = performance.now();
        }),
      );
      return;
    }
    if (waiting) {
      track(lost());
      return;
    }
    this.#viewStale = false;
    track(
      this.#publishView(context).then(
        ready => {
          // A computer that has just dropped out is looked for again soon, then less and less often.
          this.#viewPause = ready
            ? 30_000
            : Math.min(30_000, this.#viewPause < 30_000 && this.#viewPause ? this.#viewPause * 2 : 5_000);
          this.#viewAfter = performance.now() + this.#viewPause;
        },
        async () => {
          this.#viewAfter = performance.now() + 5_000;
          await lost();
        },
      ),
    );
  }

  // The name is presentation only: a plan that cannot be opened here must not hide the run.
  #program(context: Context, run: Run) {
    try {
      return planProgram(context.access.open(run.runId, run.checkpoint).plan);
    } catch {
      return null;
    }
  }

  // Asks the cloud, shows the answer to the app and reports whether an executor is ready.
  async #publishView(context: Context) {
    const run = await this.#ledger.readActive(context);
    const regularPlansAvailable = await this.#ledger.supportsExtendedPlans(context);
    const ready =
      regularPlansAvailable &&
      (await context.api.dreameReadyExtendedExecutor(context.access.scope.device).then(isUuid));
    const hold = await this.#ledger.mapHoldAvailability(context);
    if (!hold.reachable) throw new Error('Dreame map hold availability could not be verified');
    const shortcutReady =
      hold.executor !== null && (await this.#ledger.shortcutCapability(context)).ready === hold.executor;
    // Only the selected observer may issue an automatic removal. A successor
    // starts its own evidence window and cannot inherit another engine's timer.
    const observer = run?.state === 'cancel_review' ? run.owner : run?.candidate;
    const guard =
      run?.shortcut && this.#role === 'executor' && observer === context.node
        ? this.#shortcutGuard(run, context.access.open(run.runId, run.checkpoint))
        : null;
    const areaReady = !run && (await this.#ledger.areaCapability(context)).ready !== null;
    if (this.#closed || this.#roleChange) return ready;
    const view: View = [
      run,
      regularPlansAvailable,
      ready,
      hold.executor !== null,
      shortcutReady,
      guard,
      areaReady,
      run && this.#program(context, run),
    ];
    await context.bridge.project(...view);
    this.#shown = { view, device: context.access.scope.device, at: performance.now() };
    return ready;
  }

  async #read(context: Context) {
    try {
      const run = await (context.readLedger
        ? context.readLedger(() => this.#readLedger(context))
        : this.#readLedger(context));
      this.#failures = 0;
      this.#retryAfter = 0;
      return run;
    } catch (error) {
      this.#failures++;
      // The first repeat is immediate; an outage then settles at four requests a minute.
      this.#retryAfter =
        performance.now() + (this.#failures > 1 ? Math.min(15_000, 2_500 * 2 ** Math.min(this.#failures - 1, 3)) : 0);
      throw error;
    }
  }

  async #readLedger(context: Context) {
    const found = await this.#ledger.readActive(context);
    const previous = this.#run?.runId ?? this.#last;
    this.#run = found ?? (previous ? await this.#ledger.read(context, previous) : null);
    if (found && !this.#pending && this.#last !== found.runId) await this.#saveQueue(null, found.runId);
    const sameReview = this.#run?.runId === previous && this.#run?.state === 'review';
    if (!sameReview || !/^(reviewMap|reviewStation|cleanup|customizationRecovery|observingStage)/.test(this.#state)) {
      this.#state =
        this.#run?.state === 'ready' && this.#run.controlPaused ? 'pausedBetweenStages' : (this.#run?.state ?? 'ready');
    }
    return this.#run;
  }

  async #reconcileClosed(context: Context, latest: Run | null) {
    const active = latest !== null && !['complete', 'cancelled'].includes(latest.state);
    if (
      !context.bridge.reconcileClosed ||
      this.#closed ||
      performance.now() < (active ? this.#activeRecoveryProbeAfter : this.#closedProbeAfter)
    )
      return;
    if (active) this.#activeRecoveryProbeAfter = performance.now() + 10_000;
    else this.#closedProbeAfter = performance.now() + 10_000;
    try {
      const value = await context.bridge.receipt();
      if (value === null) {
        this.#localRecovery = null;
        return;
      }
      const receipt = jsonObject(value);
      if (['completed', 'cancelled', 'restored', 'reconciled'].includes(String(receipt.phase))) {
        this.#localRecovery = null;
        return;
      }
      const { run: id, stage, epoch, permit } = jsonObject(receipt.link);
      if (!isUuid(id) || !isUuid(permit) || typeof stage !== 'number' || typeof epoch !== 'number') return;
      const run = latest?.runId === id ? latest : await this.#rpc(context, { operation: 'read', runId: id });
      if (
        !run ||
        run.runId !== id ||
        run.epoch < epoch ||
        run.stage < stage ||
        (run.state !== 'cancelled' && !(run.state === 'complete' && run.stage > stage))
      )
        return;
      if (active) {
        this.#localRecovery = 'waitingForActiveRun';
        return;
      }
      const selected = context.access.open(run.runId, run.checkpoint);
      const state = jsonObject(await context.bridge.reconcileClosed(run, selected.deviceProof)).state;
      this.#localRecovery = typeof state === 'string' && state !== 'clear' ? state : null;
      if (state === 'mapConflict' || state === 'settingsConflict')
        this.#state = state === 'mapConflict' ? 'reviewMapConflict' : 'customizationRecoveryPending';
    } catch {
      // A disconnected engine or older build retains its recovery record.
    }
  }

  #rpc(context: Context, transition: HistoryTransition) {
    const generation = this.#readyEngine();
    return context.api
      .dreameHistoryRun(context.access.scope.device, {
        ...(generation ? { generation } : {}),
        ...transition,
      })
      .then(decodeLedger);
  }

  async #serial<T>(task: () => Promise<T>): Promise<T> {
    if (this.#closed || this.#work) throw new Error('Dreame history worker is busy');
    const work = (this.#work = task());
    try {
      return await work;
    } finally {
      this.#work = null;
    }
  }

  async close() {
    this.#closed = true;
    await Promise.allSettled([
      this.#work,
      this.#heartbeat,
      this.#operator,
      this.#manual,
      this.#manualWatch,
      this.#remoteControl,
      this.#view,
    ]);
  }
}
