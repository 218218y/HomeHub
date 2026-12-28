import { isDeepStrictEqual } from 'node:util';
import { isUuid, jsonObject } from './control-plane.mts';
import { dreameRunFence } from './dreame-lan.mts';
import { shortcutGuard } from './dreame-run-decision.mts';
import type { StageEvidence } from './dreame-run-evidence.mts';
import { checkedSnapshot, proof, stageCount } from './dreame-run-protocol.mts';
import type { Context, Link, Plan, Run } from './dreame-run-protocol.mts';
import { grantStage } from './dreame-run-state.mts';
import type { RunState } from './dreame-run-state.mts';

type Receipt = ReturnType<typeof jsonObject>;
/** One stage that is running, with the engine's latest receipt for it. */
interface Watched {
  context: Context;
  run: Run;
  selected: Plan;
  engine: string;
  link: Link;
  receipt: Receipt;
  until: number;
}

/**
 * Carries out the actions of a run that this computer owns. Nothing here decides which action is
 * due (dreame-run-decision.mts), and nothing is sent to the robot without a permit from the cloud.
 */
export class RunStage {
  readonly #state: RunState;
  readonly #evidence: StageEvidence;

  constructor(state: RunState, evidence: StageEvidence) {
    this.#state = state;
    this.#evidence = evidence;
  }

  /** The history, the plan and the robot are the ones the run was made for. */
  async verified(context: Context, run: Run, selected: Plan) {
    if (run.lastHistory && !(await context.bridge.verify(run.runId, run.lastHistory))) {
      this.#state.label = 'historyUnavailable';
      return false;
    }
    if ((await context.bridge.identity(run.runId)) !== selected.deviceProof || run.total !== stageCount(selected.plan))
      throw new Error('Dreame run plan or physical device changed');
    return !this.#state.closed;
  }

  async begin(context: Context, run: Run, selected: Plan, engine: string) {
    const started = performance.now();
    const next = await this.#state.rpc(context, { ...dreameRunFence(run), operation: 'begin' });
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
    this.#state.run = next;
    this.#state.refusal = null;
    const link = { run: next.runId, epoch: next.epoch, stage: next.stage, permit: next.permit };
    this.#state.active = { link, engine, phase: 'awaitingSnapshot', until: performance.now() + 55000 };
    if (this.#state.closed) return;
    await grantStage(this.#state, context, next, link, started);
    await context.bridge.stage(
      link,
      selected.plan,
      selected.plan.format === 3 && selected.plan.area ? (run.previousMapSignature ?? undefined) : undefined,
    );
  }

  /** Returns a stage that never reached the robot to the queue. */
  async requeue(context: Context, run: Run, selected: Plan) {
    if ((await context.bridge.identity(run.runId)) !== selected.deviceProof) return;
    const requeued = await this.#state.rpc(context, { ...dreameRunFence(run), operation: 'requeue_unstarted' });
    this.#state.run = requeued;
    // The engine refused this stage for a reason no retry can change, and it never
    // reached the robot. Ending the run tells every screen instead of retrying forever.
    const refused = this.#state.refusal;
    if (
      refused?.permanent &&
      requeued?.state === 'ready' &&
      requeued.runId === refused.run &&
      requeued.stage === refused.stage
    )
      this.#state.run = await this.#state.rpc(context, { ...dreameRunFence(requeued), operation: 'cancel' });
  }

  async confirm(context: Context, run: Run, selected: Plan) {
    const event = run.pendingHistory;
    if (
      !event ||
      (await context.bridge.identity(run.runId)) !== selected.deviceProof ||
      !(await context.bridge.verify(run.runId, event))
    )
      return;
    this.#state.run = await this.#state.rpc(context, { ...dreameRunFence(run), operation: 'confirm', event });
    this.#state.active = null;
  }

  async observe(context: Context, run: Run, selected: Plan) {
    const engine = this.#state.readyEngine();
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
    if (same && typeof receipt?.phase === 'string') this.#follow(run, engine, saved.permit as string, receipt.phase);
    const active = this.#state.active;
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
    if (!same && (await this.#refused(context, link)) && this.#state.refusal?.permanent && !this.#state.closed) {
      // Nothing reached the robot. Return the stage to the queue now; the next tick ends the run.
      await context.bridge.grant(null);
      this.#state.run = await this.#state.rpc(context, { ...move, operation: 'abandon', permit: link.permit });
      this.#state.active = null;
      return;
    }
    if (same && receipt?.phase === 'checkpoint' && !this.#state.closed && performance.now() < active.until) {
      await this.#checkpoint(context, run, selected, link, receipt);
      return;
    }
    if (same && receipt && run.mapHold) {
      if (receipt.phase === 'held' && performance.now() < active.until) {
        await this.confirmHold(context, run, selected, engine);
        return;
      }
      if (receipt.phase === 'recovery') active.until = 0;
    } else if (same && receipt) {
      if (await this.#report({ context, run, selected, engine, link, receipt, until: active.until })) return;
      if (receipt.phase === 'recovery') active.until = 0;
    }
    if (performance.now() >= active.until) {
      await context.bridge.grant(null);
      this.#state.run = await this.#state.rpc(context, { ...move, operation: 'abandon', permit: link.permit });
      this.#state.active = null;
    }
  }

  /** Remembers the phase the robot reports, and how long to wait for the next one. */
  #follow(run: Run, engine: string, permit: string, phase: string) {
    if (!this.#state.active || this.#state.active.link.permit !== permit || this.#state.active.phase !== phase) {
      const duration = phase === 'sweeping' || phase === 'mopping' ? 4 * 3600000 + 120000 : 240000;
      this.#state.active = {
        link: { run: run.runId, epoch: run.epoch, stage: run.stage, permit },
        engine,
        phase,
        until: performance.now() + duration,
      };
    }
  }

  /** Keeps the state of the robot before the stage in the cloud, and only then lets the engine go on. */
  async #checkpoint(context: Context, run: Run, selected: Plan, link: Link, receipt: Receipt) {
    const snapshot = checkedSnapshot(
      { snapshot: receipt.snapshot, digest: receipt.snapshotProof },
      run.runId,
      run.stage,
      context.access.scope.floor,
    );
    if ((snapshot.snapshot.mapOnly === true) !== run.mapHold) throw new Error('Dreame map hold checkpoint changed');
    if (!run.recovery) {
      this.#state.run = await this.#state.rpc(context, {
        ...dreameRunFence(run),
        operation: 'checkpoint',
        permit: link.permit,
        recovery: context.access.sealRecovery(run.runId, run.stage, snapshot),
      });
    } else {
      const persisted = context.access.openRecovery(run.runId, run.stage, run.recovery);
      if (!isDeepStrictEqual(persisted, snapshot)) throw new Error('Dreame recovery checkpoint changed');
      await context.bridge.commit(link, selected.plan, persisted.digest, !run.mapHold && run.stageIntentProtocol);
    }
  }

  /** Reports what the engine did in this stage. Returns true when there is nothing more to do in this tick. */
  async #report(watched: Watched) {
    const { context, run, selected, engine, link, receipt, until } = watched;
    const move = dreameRunFence(run);
    if (run.stageIntentProtocol && receipt.stageIntent != null && !this.#state.closed && performance.now() < until) {
      if (!(await this.#settleIntent(watched))) return true;
    }
    const event = receipt.phase === 'completed' ? receipt.evidence : receipt.observedEnd;
    if (
      (!proof(event) || (run.stationProgressProtocol && proof(receipt.stationCleaningEnd))) &&
      run.stageObservationProtocol &&
      !run.stageWitness &&
      run.stageIntentDigest &&
      receipt.stageWitness != null
    ) {
      if ((await this.#witness(watched, run.stageIntentDigest)) && run.stationProgressProtocol) return true;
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
      return true;
    if (proof(event) && !run.observedEnd) {
      this.#state.run = await this.#state.rpc(context, {
        ...move,
        operation: 'observe_completion',
        permit: link.permit,
        event,
      });
      return true;
    }
    if (receipt.phase === 'completed' && proof(event) && run.observedEnd === event) {
      this.#state.run = await this.#state.rpc(context, {
        ...move,
        operation: 'witness',
        permit: link.permit,
        event,
        ...(selected.plan.format === 3 && selected.plan.area && isUuid(receipt.nextMapSignature)
          ? { mapSignature: receipt.nextMapSignature }
          : {}),
      });
      return true;
    }
    return false;
  }

  /**
   * Records in the cloud what is about to be sent, and grants the sending only when the record is there and the lease
   * was renewed. Returns false when this computer no longer owns the stage.
   */
  async #settleIntent({ context, run, engine, link, receipt }: Watched) {
    const move = dreameRunFence(run);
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
      const renewed = await this.#state.rpc(context, { ...move, operation: 'renew' });
      if (
        !renewed ||
        renewed.state !== 'dispatching' ||
        renewed.owner !== context.node ||
        renewed.generation !== engine ||
        renewed.version !== run.version ||
        renewed.stage !== run.stage ||
        renewed.epoch !== run.epoch ||
        this.#state.closed
      )
        return false;
      const budget = Math.floor(
        Math.min(
          5000,
          Date.parse(renewed.leaseUntil) - Date.parse(renewed.serverNow) - (performance.now() - now) - 1000,
        ),
      );
      if (budget >= 1500) await context.bridge.grant(link, Date.now() + budget, intentProof);
    }
    return true;
  }

  /** Records that the robot was seen working. Returns whether the station has to finish as well. */
  async #witness({ context, run, engine, link, receipt }: Watched, intentDigest: string) {
    const witness = jsonObject(receipt.stageWitness);
    if (
      witness.intentProof !== intentDigest ||
      !Number.isSafeInteger(witness.seenAtSecs) ||
      typeof witness.stationRequired !== 'boolean'
    )
      throw new Error('Invalid Dreame stage witness');
    await context.api.dreameStageObservation(
      context.access.scope.device,
      dreameRunFence(run),
      link.permit,
      engine,
      intentDigest,
      {
        witness: context.access.sealStageWitness(run.runId, run.stage, { format: 1, link, witness }),
        stationRequired: witness.stationRequired,
      },
    );
    return witness.stationRequired;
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
    this.#state.refusal = {
      run: link.run,
      stage: link.stage,
      reason: refusal.reason,
      permanent: refusal.permanent === true,
    };
    return true;
  }

  async confirmHold(context: Context, run: Run, selected: Plan, engine: string) {
    if (this.#state.closed || !run.recovery || (await context.bridge.identity(run.runId)) !== selected.deviceProof)
      return;
    const recovery = context.access.openRecovery(run.runId, run.stage, run.recovery);
    if (recovery.snapshot.mapOnly !== true) throw new Error('Missing Dreame map hold recovery proof');
    const position = jsonObject(await context.bridge.classify(recovery.snapshot)).position;
    if (position !== 'temporary') {
      this.#state.label = position === 'conflict' ? 'reviewMapConflict' : 'reviewMapOriginal';
      return;
    }
    const { permit } = jsonObject(recovery.snapshot.link);
    if (this.#state.closed || !isUuid(permit)) return;
    const held = await this.#state.rpc(context, {
      ...dreameRunFence(run),
      operation: 'confirm_hold',
      permit,
      generation: engine,
    });
    if (held?.mapHeld) {
      this.#state.run = held;
      this.#state.active = null;
      await context.bridge.grant(null).catch(() => {});
    }
  }

  async cleanup(context: Context, run: Run, selected: Plan) {
    if (!run.recovery || this.#state.closed || (await context.bridge.identity(run.runId)) !== selected.deviceProof)
      return;
    const event = run.state === 'cancel_review' ? undefined : (run.observedEnd ?? undefined);
    if (run.state !== 'cancel_review' && (!event || !(await context.bridge.verify(run.runId, event)))) return;
    const snapshot = context.access.openRecovery(run.runId, run.stage, run.recovery);
    if ((snapshot.snapshot.mapOnly === true) !== run.mapHold) throw new Error('Dreame cleanup snapshot changed');
    const guarded = selected.plan.format === 4 && selected.plan.release;
    const guard = shortcutGuard(run, selected);
    // A permit in force refuses the Stop that would prove the end, so none is asked for before the proof.
    const ended = this.#state.health?.endedShortcut;
    if (guarded && (!guard || (ended !== undefined && ended !== run.runId))) {
      this.#state.label = 'reviewShortcutEvidence';
      return;
    }
    const move = dreameRunFence(run);
    const output = guarded ? { event: 'shortcut-cleanup-v2' } : event ? { event } : {};
    const started = performance.now();
    const permitted = await this.#state.rpc(context, { ...move, ...output, operation: 'cleanup' }).catch(error => {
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
      this.#state.closed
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
      this.#state.label =
        typeof result.state === 'string' ? (reason.get(result.state) ?? 'cleanupPending') : 'cleanupPending';
      return;
    }
    this.#state.run = await this.#state.rpc(context, {
      ...move,
      ...output,
      operation: 'cleanup_done',
      permit: permitted.cleanupPermit,
      ...(selected.plan.format === 3 && selected.plan.area && isUuid(result.nextMapSignature)
        ? { mapSignature: result.nextMapSignature }
        : {}),
    });
  }
}
