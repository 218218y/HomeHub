// Qualifying what happened to a stage from durable evidence: the sealed intent and
// witness, the robot's own history, and the dock's cleaning cycle. Nothing here
// sends a command to the robot or infers completion from an acknowledgement.
import { isDeepStrictEqual } from 'node:util';
import { isUuid, jsonObject } from './control-plane.mts';
import { dreameRunFence } from './dreame-lan.mts';
import { proof } from './dreame-run-protocol.mts';
import type { Context, Plan, Run } from './dreame-run-protocol.mts';

export class StageEvidence {
  #closed: () => boolean;
  #report: (state: string) => void;
  #observationProbe: { key: string; until: number } | null = null;
  #stationObservation: { run: string; stage: number; permit: string; event: string; until: number } | null = null;

  constructor(closed: () => boolean, report: (state: string) => void) {
    this.#closed = closed;
    this.#report = report;
  }

  async recordStation(context: Context, run: Run, permit: string, engine: string, event: unknown, verified: boolean) {
    if (
      !run.stationProgressProtocol ||
      !run.stageWitness ||
      !run.stageIntentDigest ||
      !proof(event) ||
      this.#closed() ||
      run.owner !== context.node ||
      run.generation !== engine ||
      run.stationVerified ||
      (!verified && run.stationCleaningEnd === event)
    )
      return false;
    return (
      (await context.api.dreameStationProgress(
        context.access.scope.device,
        dreameRunFence(run),
        permit,
        engine,
        run.stageIntentDigest,
        event,
        verified,
      )) === true
    );
  }

  async observeSuccessor(context: Context, run: Run, selected: Plan, engine: string | null) {
    if (
      !run.recovery ||
      !run.stageIntent ||
      !run.stageWitness ||
      !run.stageIntentAt ||
      !run.stageIntentDigest ||
      this.#closed() ||
      typeof context.bridge.observeStage !== 'function'
    )
      return false;
    const recovery = context.access.openRecovery(run.runId, run.stage, run.recovery);
    const savedIntent = jsonObject(context.access.openStageIntent(run.runId, run.stage, run.stageIntent));
    const savedWitness = jsonObject(context.access.openStageWitness(run.runId, run.stage, run.stageWitness));
    const link = jsonObject(recovery.snapshot.link);
    const intent = jsonObject(savedIntent.stageIntent);
    const witness = jsonObject(savedWitness.witness);
    if (
      savedIntent.format !== 1 ||
      savedWitness.format !== 1 ||
      savedIntent.snapshotProof !== recovery.digest ||
      !isDeepStrictEqual(savedIntent.link, link) ||
      !isDeepStrictEqual(savedWitness.link, link) ||
      !isUuid(link.permit) ||
      intent.commandId !== link.permit ||
      witness.intentProof !== run.stageIntentDigest ||
      !Number.isSafeInteger(intent.sentAtSecs) ||
      !Number.isSafeInteger(witness.seenAtSecs) ||
      typeof witness.stationRequired !== 'boolean' ||
      Math.abs(Date.parse(run.stageIntentAt) - Number(intent.sentAtSecs) * 1000) > 30_000
    )
      return false;
    const cached = this.#stationObservation;
    if (
      cached?.run === run.runId &&
      cached.stage === run.stage &&
      cached.permit === link.permit &&
      cached.until > performance.now()
    ) {
      if (
        run.state === 'review' &&
        engine &&
        (await this.recordStation(context, run, link.permit, engine, cached.event, true))
      )
        return true;
      // Keep qualified evidence until the current coordinator fence is ready.
      return false;
    }
    const key = `${run.runId}:${run.version}`;
    if (this.#observationProbe?.key === key && performance.now() < this.#observationProbe.until) return false;
    this.#observationProbe = { key, until: performance.now() + 8000 };
    const response = jsonObject(await context.bridge.observeStage(recovery, selected, intent, witness));
    if (response.state === 'active') this.#report('observingStage');
    if (response.state === 'stationRequired') {
      this.#report('reviewStationRequired');
      if (!run.stationProgressProtocol || !witness.stationRequired || !proof(response.event)) return false;
      const verified = response.stationVerified === true;
      if (verified)
        this.#stationObservation = {
          run: run.runId,
          stage: run.stage,
          permit: link.permit,
          event: response.event,
          until: performance.now() + 30_000,
        };
      return (
        run.state === 'review' &&
        !!engine &&
        (await this.recordStation(context, run, link.permit, engine, response.event, verified))
      );
    }
    if (
      response.state !== 'completed' ||
      !proof(response.event) ||
      witness.stationRequired ||
      this.#closed() ||
      run.state !== 'review' ||
      !engine ||
      run.owner !== context.node ||
      run.generation !== engine
    )
      return false;
    return (
      (await context.api.dreameStageObservation(
        context.access.scope.device,
        dreameRunFence(run),
        link.permit,
        engine,
        run.stageIntentDigest,
        { endEvent: response.event },
      )) === true
    );
  }
}
