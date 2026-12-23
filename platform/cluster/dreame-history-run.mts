// Coordinates one L20 cleaning run across computers. This class owns the loop: when the cloud is
// read, when the engine is asked, and that only one piece of work changes the run at a time. What
// comes next is decided in dreame-run-decision.mts, a pure function; the other dreame-run-* modules
// carry it out, and none of them runs a loop.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isUuid, jsonObject } from './control-plane.mts';
import { dreameRunFence } from './dreame-lan.mts';
import { RunControls } from './dreame-run-controls.mts';
import {
  awaitsLateEvidence,
  finished,
  leaseExpired,
  needsCancelledStop,
  needsMapReview,
  nextAction,
  observableBySuccessor,
  shortcutConsentExpired,
} from './dreame-run-decision.mts';
import { runDiagnostics } from './dreame-run-diagnostics.mts';
import { StageEvidence } from './dreame-run-evidence.mts';
import { RunLedger } from './dreame-run-ledger.mts';
import { ManualAdmission } from './dreame-run-manual.mts';
import { RunPresence } from './dreame-run-presence.mts';
import type { Context, Role, Run } from './dreame-run-protocol.mts';
import { RunReview } from './dreame-run-review.mts';
import { RunStage } from './dreame-run-stage.mts';
import { RunState } from './dreame-run-state.mts';
import { RunStore } from './dreame-run-store.mts';
import type { LocalAuthority } from './dreame-run-store.mts';
import { RunSubmission } from './dreame-run-submission.mts';
import { RunView } from './dreame-run-view.mts';

export { dreameRunEndpoint } from './dreame-run-endpoint.mts';
export { dreameRunAccess } from './dreame-run-protocol.mts';
export type { HistoryTransition, RunAccess } from './dreame-run-protocol.mts';
export { viewRepeat } from './dreame-run-view.mts';

export class DreameHistoryWorker {
  readonly #state = new RunState();
  readonly #store: RunStore;
  readonly #controls = new RunControls(() => this.#state.closed);
  readonly #evidence = new StageEvidence(
    () => this.#state.closed,
    label => {
      this.#state.label = label;
    },
  );
  readonly #ledger = new RunLedger((context, transition) => this.#state.rpc(context, transition));
  readonly #review = new RunReview(this.#state, this.#evidence);
  readonly #stage = new RunStage(this.#state, this.#evidence);
  readonly #view: RunView;
  readonly #presence: RunPresence;
  readonly #submission: RunSubmission;
  readonly #admission: ManualAdmission;
  #heartbeat: Promise<void> | null = null;
  #pulseAfter = 0;
  #wasIdle = false;
  #failures = 0;
  #retryAfter = 0;
  #manual: Promise<void> | null = null;
  #manualWatch: Promise<void> | null = null;
  #manualWatchRetryAt = 0;
  #remoteControl: Promise<void> | null = null;
  #work: Promise<unknown> | null = null;
  #operator: Promise<unknown> | null = null;

  constructor(path: string) {
    this.#store = new RunStore(path);
    this.#view = new RunView(this.#state, this.#store, this.#ledger);
    this.#presence = new RunPresence(this.#state, this.#ledger, this.#view);
    this.#submission = new RunSubmission(
      this.#state,
      this.#store,
      this.#ledger,
      task => this.#operatorCommand(task),
      context => this.#read(context),
    );
    this.#admission = new ManualAdmission(
      () => this.#state.closed,
      (context, request, floor, draft) => this.#submission.webStart(context, request, floor, draft),
    );
  }

  async load() {
    const valid = await this.#store.load();
    if (!valid) this.#state.label = 'configurationError';
    else if (this.#store.role) this.#state.label = 'waiting';
    if (this.#store.roleChange) this.#state.label = 'roleChangePending';
  }

  status() {
    const run = this.#state.run;
    const times = this.#admission.times();
    return {
      role: this.#store.role,
      state: this.#store.localAuthority?.phase ?? this.#state.label,
      pending: this.#store.pending?.id ?? null,
      ...(times.length
        ? { manualAdmission: { samples: times.length, rpcP95Ms: times[Math.ceil(times.length * 0.95) - 1] } }
        : {}),
      ...(this.#review.localRecovery ? { localRecovery: this.#review.localRecovery } : {}),
      ...(this.#state.refusal ? { stageRefused: this.#state.refusal } : {}),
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
      this.#store.localAuthority &&
      arg === undefined &&
      executor === undefined &&
      request === undefined
    )
      return { role: this.#store.role, state: this.#store.localAuthority.phase, cloudHandoff: false };
    if (action === 'check' && arg === undefined && executor === undefined && request === undefined)
      return runDiagnostics(this.#state, this.#store.role, context);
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
      } else if (this.#store.localAuthority) {
        throw new Error('Return Dreame to coordinated execution before using run commands');
      } else if (action === 'enable' && (arg === 'controller' || arg === 'executor') && executor === undefined) {
        await this.#changeRole(context, arg);
      } else if (action === 'disable' && arg === undefined && executor === undefined) {
        await this.#changeRole(context, null);
      } else if (
        this.#store.role &&
        !this.#store.roleChange &&
        (action === 'start' || action === 'start-regular') &&
        isUuid(arg) &&
        isUuid(executor)
      ) {
        if (request !== undefined && !isUuid(request)) throw new Error('Invalid Dreame request ID');
        await this.#submission.start(context, arg, executor, request, action === 'start-regular');
      } else if (this.#store.role && action === 'cancel' && isUuid(arg) && executor === undefined) {
        const run = await this.#state.rpc(context, { operation: 'read', runId: arg });
        if (!run) throw new Error('Dreame coordinated run is unavailable');
        this.#state.run = await this.#state.rpc(context, { ...dreameRunFence(run), operation: 'cancel' });
        this.#state.label = 'cancelling';
      } else
        throw new Error(
          'Use status, check, enable controller|executor, disable, start SHORTCUT_UUID or start-regular PRESET_UUID with EXECUTOR_NODE_UUID [REQUEST_UUID], or cancel RUN_UUID',
        );
      return this.status();
    });
  }

  async #changeExecutionAuthority(context: Context, local: boolean) {
    if (
      !context.api.dreameSetLocalAuthority ||
      this.#store.role !== 'executor' ||
      this.#store.roleChange ||
      this.#store.pending
    )
      throw new Error('Local execution requires an approved executor and a settled submission queue');
    const previous = this.#store.localAuthority;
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
    await this.#store.saveLocalAuthority(next);
    if (local) {
      const reserved = await context.api
        .dreameSetLocalAuthority(scope.device, next.request, true)
        .catch(async error => {
          if (!previous && error instanceof Error && 'status' in error && error.status === 409)
            await this.#store.saveLocalAuthority(null);
          throw error;
        });
      if (reserved !== true) throw new Error('Local execution was not reserved in the cloud');
      if (jsonObject(await context.bridge.setExecutionAuthority(true)).local !== true)
        throw new Error('The Dreame engine did not enable local execution');
      await this.#store.saveLocalAuthority({ ...next, phase: 'local' });
    } else {
      // Reserve locally until the engine has re-armed and verified physical rest.
      if (jsonObject(await context.bridge.setExecutionAuthority(false)).local !== false)
        throw new Error('The Dreame engine is still accepting local writes');
      if ((await context.api.dreameSetLocalAuthority(scope.device, next.request, false)) !== false)
        throw new Error('The cloud did not release local authority');
      await this.#store.saveLocalAuthority(null);
      this.#state.label = 'waiting';
    }
  }

  async #operatorCommand<T>(task: () => Promise<T>): Promise<T> {
    if (this.#state.closed || this.#operator) throw new Error('Dreame history worker is busy');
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
    if (this.#store.pending) throw new Error('A Dreame submission still awaits confirmation');
    await this.#read(context);
    if ((await context.api.dreameActiveRun(context.access.scope.device)) !== null)
      throw new Error('A coordinated run is still active');
    await this.#store.beginRoleChange(target);
    this.#state.label = 'roleChangePending';
    const receipt = jsonObject(await (target ? context.bridge.arm() : context.bridge.disarm()));
    if (receipt.armed !== (target !== null)) throw new Error('Dreame engine did not confirm the role change');
    await this.#store.finishRoleChange(target);
    this.#state.label = target ? 'waiting' : 'disabled';
  }

  tick(context: Context | null) {
    if ((!this.#store.role && !this.#store.roleChange) || this.#store.localAuthority || this.#state.closed) return;
    if (this.#store.roleChange) {
      if (!context || this.#work || this.#operator) return;
      const target = this.#store.roleChange.target;
      return this.#serial(() => this.#changeRole(context, target)).catch(() => {
        this.#state.label = 'roleChangePending';
      });
    }
    if (!context) {
      this.#state.label = this.#store.pending ? 'submissionPending' : 'waiting';
      this.#state.health = null;
      this.#view.forget();
      return;
    }
    // Idle means the cloud says the ledger is unchanged and this computer has no run to drive.
    const idle =
      context.quiet?.() === true &&
      !this.#store.pending &&
      !this.#operator &&
      (!this.#state.run || finished(this.#state.run));
    if (this.#wasIdle && !idle) this.#view.expire();
    this.#wasIdle = idle;
    // With no run to drive, an unreachable cloud is asked again at a growing interval. A run in play
    // is never slowed down, and a person's command is still served below.
    const settled = !this.#store.pending && !this.#operator && (!this.#state.run || finished(this.#state.run));
    const waiting = settled && performance.now() < this.#retryAfter;
    if (typeof context.bridge.project === 'function' && !this.#view.work) this.#view.refresh(context, idle, waiting);
    this.#serviceManual(context);
    if (
      this.#store.role === 'executor' &&
      this.#state.run?.state === 'dispatching' &&
      this.#state.run.owner === context.node &&
      !this.#remoteControl
    ) {
      this.#remoteControl = this.#controls
        .deliver(context, this.#state.run)
        .catch(() => {})
        .finally(() => {
          this.#remoteControl = null;
        });
    }
    if (
      this.#store.role === 'executor' &&
      !this.#heartbeat &&
      !waiting &&
      (!idle || !this.#state.health || performance.now() >= this.#pulseAfter)
    ) {
      this.#heartbeat = this.#presence
        .pulse(context, idle)
        .catch(() => {
          this.#state.health = null;
        })
        .finally(() => {
          this.#heartbeat = null;
          this.#pulseAfter = performance.now() + (idle ? 5000 : 0);
        });
    }
    if (this.#work || this.#operator || waiting) return this.#heartbeat;
    return this.#serial(async () => {
      try {
        if (this.#store.pending) await this.#submission.submit(context);
        if (this.#store.role === 'executor' && !this.#state.health) await this.#heartbeat;
        const run = idle ? this.#state.run : await this.#read(context);
        if (!run || finished(run)) {
          await this.#review.reconcileClosed(context, run);
          return;
        }
        await this.#review.reconcileClosed(context, run);
        if (this.#store.role !== 'executor') return;
        await this.#advance(context, run);
      } catch {
        this.#state.label = this.#store.pending ? 'submissionPending' : 'waiting';
      }
    });
  }

  /** One transition at most. Every one of them is fenced by the run's owner, epoch and version. */
  async #advance(context: Context, run: Run) {
    const state = this.#state;
    const selected = context.access.open(run.runId, run.checkpoint);
    if ((selected.plan.format === 4) !== run.mapHold) throw new Error('Dreame map hold format changed');
    if (shortcutConsentExpired(run, selected)) {
      // The database checks its own consent deadline and locks the run
      // against concurrent admission before converting it to cancellation.
      await state.rpc(context, { ...dreameRunFence(run), operation: 'expire_shortcut_hold' });
      return;
    }
    if (run.mapHeld && run.state !== 'cancel_review') return;
    if (needsCancelledStop(run)) {
      state.active = null;
      await this.#controls.stopCancelledStage(context, run, selected).catch(() => {});
    }
    if (awaitsLateEvidence(run, context.node) && (await this.#review.recordLateEvidence(context, run, selected)))
      return;
    if (needsMapReview(run)) await this.#review.classifyMap(context, run, selected);
    const engine = state.readyEngine();
    if (
      observableBySuccessor(run) &&
      (!engine || !leaseExpired(run)) &&
      (await this.#evidence.observeSuccessor(context, run, selected, engine).catch(() => false))
    )
      return;
    const { stageIntent = false, mapHold = false } = state.health ?? {};
    const action = nextAction(run, { node: context.node, engine: engine ? { stageIntent, mapHold } : null });
    if (action === 'wait' || !engine) return;
    switch (action) {
      case 'claim':
        state.run = await state.rpc(context, { ...dreameRunFence(run), operation: 'claim' });
        state.active = null;
        return;
      case 'yield':
        state.active = null;
        return;
      case 'confirmHold':
        return this.#stage.confirmHold(context, run, selected, engine);
      case 'requeue':
        return this.#stage.requeue(context, run, selected);
      case 'cleanup':
        return this.#stage.cleanup(context, run, selected);
      case 'confirm':
        return this.#stage.confirm(context, run, selected);
      case 'observe':
        return this.#stage.observe(context, run, selected);
      case 'upgradeEngine':
        state.label = 'engineUpgradeRequired';
        return;
      case 'release':
        if (await this.#stage.verified(context, run, selected))
          state.run = await state.rpc(context, { ...dreameRunFence(run), operation: 'release' });
        return;
      case 'begin':
        if (await this.#stage.verified(context, run, selected)) await this.#stage.begin(context, run, selected, engine);
    }
  }

  wakeManual(resolve: () => Context | null) {
    if (
      !this.#store.role ||
      this.#store.roleChange ||
      this.#store.localAuthority ||
      this.#state.closed ||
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
    if (!this.#store.role || this.#store.roleChange || this.#store.localAuthority || this.#state.closed || this.#manual)
      return;
    this.#manual = this.#admission
      .authorize(context)
      .catch(() => {})
      .finally(() => {
        this.#manual = null;
      });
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
    const previous = this.#state.run?.runId ?? this.#store.last;
    this.#state.run = found ?? (previous ? await this.#ledger.read(context, previous) : null);
    if (found && !this.#store.pending && this.#store.last !== found.runId)
      await this.#store.saveQueue(null, found.runId);
    const sameReview = this.#state.run?.runId === previous && this.#state.run?.state === 'review';
    if (
      !sameReview ||
      !/^(reviewMap|reviewStation|cleanup|customizationRecovery|observingStage)/.test(this.#state.label)
    ) {
      this.#state.label =
        this.#state.run?.state === 'ready' && this.#state.run.controlPaused
          ? 'pausedBetweenStages'
          : (this.#state.run?.state ?? 'ready');
    }
    return this.#state.run;
  }

  async #serial<T>(task: () => Promise<T>): Promise<T> {
    if (this.#state.closed || this.#work) throw new Error('Dreame history worker is busy');
    const work = (this.#work = task());
    try {
      return await work;
    } finally {
      this.#work = null;
    }
  }

  async close() {
    this.#state.closed = true;
    await Promise.allSettled([
      this.#work,
      this.#heartbeat,
      this.#operator,
      this.#manual,
      this.#manualWatch,
      this.#remoteControl,
      this.#view.work,
    ]);
  }
}
