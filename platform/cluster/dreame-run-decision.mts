import type { Plan, Run } from './dreame-run-protocol.mts';

// Which transition of a coordinated run comes next. Only facts go in and only a name comes out: no
// clock, network or robot. The table that this holds is apps/dreame/docs/coordinated-run-states.md.

/** What this computer knows apart from the run itself. */
export interface RunFacts {
  node: string;
  /** Null when the local engine has not proven its readiness in the last seconds. */
  engine: { stageIntent: boolean; mapHold: boolean } | null;
}

export type RunAction =
  /** Nothing is this computer's to do now. */
  | 'wait'
  /** The lease ended and another computer is the candidate: forget the local stage. */
  | 'yield'
  | 'claim'
  | 'confirmHold'
  | 'requeue'
  | 'cleanup'
  | 'confirm'
  | 'observe'
  | 'upgradeEngine'
  /** Give the run to the preferred computer at the boundary between two stages. */
  | 'release'
  | 'begin';

export const finished = (run: Pick<Run, 'state'>) => run.state === 'complete' || run.state === 'cancelled';

/**
 * Nothing moves by itself: there is no run, or its map is only held while the robot cleans on its own.
 * A hold whose native shortcut was not admitted yet still has a deadline to keep.
 */
export const atRest = (run: Run | null) =>
  !run ||
  finished(run) ||
  (run.mapHeld && run.state !== 'cancel_review' && !(run.shortcut && run.shortcut.admitted === null));

const inReview = (run: Run) => run.state === 'review' || run.state === 'cancel_review';

export const leaseExpired = (run: Run) => Date.parse(run.leaseUntil) <= Date.parse(run.serverNow);

/** The consent for a native shortcut ended before the database admitted it. */
export function shortcutConsentExpired(run: Run, { plan }: Plan): boolean {
  return (
    run.mapHold &&
    run.state !== 'cancel_review' &&
    plan.format === 4 &&
    Boolean(plan.native) &&
    run.shortcut !== null &&
    run.shortcut !== undefined &&
    run.shortcut.admitted === null &&
    Date.parse(run.serverNow) >= plan.native!.expires
  );
}

/** A stage that was cancelled in the air: its physical stop is confirmed before the map is restored. */
export const needsCancelledStop = (run: Run) => !run.mapHold && run.state === 'cancel_review' && run.recovery !== null;

/** The dispatcher may still hold evidence of a stage whose lease it lost. */
export const awaitsLateEvidence = (run: Run, node: string) =>
  !run.mapHold && run.state === 'review' && run.recovery !== null && !run.pendingHistory && run.dispatcher === node;

export const needsMapReview = (run: Run) => !run.mapHold && run.state === 'review' && Boolean(run.recovery);

/** A recorded intent and witness let another computer follow the stage in the robot's own history. */
export const observableBySuccessor = (run: Run) =>
  run.stageObservationProtocol &&
  run.recovery !== null &&
  run.stageWitness !== null &&
  run.stageIntent !== null &&
  !run.observedEnd &&
  !run.pendingHistory &&
  (run.state === 'review' || (run.state === 'dispatching' && leaseExpired(run)));

export function nextAction(run: Run, { node, engine }: RunFacts): RunAction {
  if (!engine || (run.mapHold && !engine.mapHold)) return 'wait';
  const review = inReview(run);
  // No recovery record means that no physical write was permitted.
  const unstarted = review && run.recovery === null && run.dispatcher !== null;
  const recoverable =
    run.recovery !== null && (run.state === 'cancel_review' || (run.state === 'review' && run.observedEnd !== null));
  const adoptHold = run.mapHold && run.state === 'review' && run.recovery !== null;
  if (leaseExpired(run)) {
    const evidence = unstarted || run.pendingHistory !== null || recoverable || observableBySuccessor(run) || adoptHold;
    return run.candidate === node && (!review || evidence) ? 'claim' : 'yield';
  }
  if (run.owner !== node) return 'wait';
  if (adoptHold) return 'confirmHold';
  if (unstarted) return 'requeue';
  if (recoverable && (run.state === 'cancel_review' || !run.pendingHistory)) return 'cleanup';
  if (run.state === 'cancel_review') return 'wait';
  if (run.pendingHistory) return 'confirm';
  if (run.state === 'dispatching') return 'observe';
  if (run.state !== 'ready' || run.controlPaused) return 'wait';
  if (run.stageIntentProtocol && !engine.stageIntent) return 'upgradeEngine';
  return run.boundarySuccessor ? 'release' : 'begin';
}

/** The proof that lets the engine end a hold it was given for one native shortcut. */
export function shortcutGuard(run: Run, { plan }: Plan) {
  if (
    plan.format !== 4 ||
    !plan.release ||
    !plan.native ||
    !run.shortcut ||
    plan.native.request !== run.shortcut.request
  )
    return null;
  return { ...run.shortcut, stages: plan.native.stages };
}
