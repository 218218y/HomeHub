import { isUuid, jsonObject } from './control-plane.mts';
import { dreameRunFence } from './dreame-lan.mts';
import { finished } from './dreame-run-decision.mts';
import type { StageEvidence } from './dreame-run-evidence.mts';
import { proof } from './dreame-run-protocol.mts';
import type { Context, Plan, Run } from './dreame-run-protocol.mts';
import type { RunState } from './dreame-run-state.mts';

/** What the local engine still knows about a stage that was interrupted or already closed. */
export class RunReview {
  readonly #state: RunState;
  readonly #evidence: StageEvidence;
  #reviewed: string | null = null;
  #closedProbeAfter = 0;
  #activeRecoveryProbeAfter = 0;
  #localRecovery: string | null = null;

  constructor(state: RunState, evidence: StageEvidence) {
    this.#state = state;
    this.#evidence = evidence;
  }

  get localRecovery() {
    return this.#localRecovery;
  }

  /** Answers true when a completion that was seen after the lease ended has now been recorded. */
  async recordLateEvidence(context: Context, run: Run, selected: Plan) {
    const value = await context.bridge.receipt();
    if (value === null) return false;
    const receipt = jsonObject(value);
    const link = jsonObject(receipt.link);
    const restored = receipt.phase === 'completed';
    const event = restored ? receipt.evidence : receipt.observedEnd;
    const engine = this.#state.readyEngine();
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
      return true;
    if (
      (restored || !run.observedEnd) &&
      proof(event) &&
      link.run === run.runId &&
      link.stage === run.stage &&
      isUuid(link.permit) &&
      (await context.bridge.identity(run.runId)) === selected.deviceProof
    ) {
      this.#state.run = await this.#state.rpc(context, {
        ...dreameRunFence(run),
        operation: restored ? 'late_witness' : 'observe_late_completion',
        permit: link.permit,
        event,
        ...(restored && selected.plan.format === 3 && selected.plan.area && isUuid(receipt.nextMapSignature)
          ? { mapSignature: receipt.nextMapSignature }
          : {}),
      });
      return true;
    }
    return false;
  }

  /** Shows once for each version of the run what the robot's map is now. */
  async classifyMap(context: Context, run: Run, selected: Plan) {
    const version = run.runId + ':' + run.version;
    if (!run.recovery || this.#reviewed === version) return;
    if ((await context.bridge.identity(run.runId)) !== selected.deviceProof) return;
    const recovery = context.access.openRecovery(run.runId, run.stage, run.recovery);
    const observation = jsonObject(await context.bridge.classify(recovery.snapshot)).position;
    if (observation !== 'original' && observation !== 'temporary' && observation !== 'conflict') return;
    this.#reviewed = version;
    this.#state.label = 'reviewMap' + observation[0]!.toUpperCase() + observation.slice(1);
  }

  /** Lets the engine drop the recovery record of a run that the cloud has closed. */
  async reconcileClosed(context: Context, latest: Run | null) {
    const active = latest !== null && !finished(latest);
    if (
      !context.bridge.reconcileClosed ||
      this.#state.closed ||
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
      const run = latest?.runId === id ? latest : await this.#state.rpc(context, { operation: 'read', runId: id });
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
        this.#state.label = state === 'mapConflict' ? 'reviewMapConflict' : 'customizationRecoveryPending';
    } catch {
      // A disconnected engine or older build retains its recovery record.
    }
  }
}
