import type { Context, HistoryTransition, Link, Run } from './dreame-run-protocol.mts';
import { decodeLedger } from './dreame-run-protocol.mts';

/** The stage attempt that this computer owns, and until when its evidence is awaited. */
export type ActiveStage = { link: Link; engine: string; phase: string; until: number };

/** What is known of the run now. Only the coordinator (dreame-history-run.mts) and its parts write here. */
export class RunState {
  run: Run | null = null;
  active: ActiveStage | null = null;
  /** The last proof that the local engine is ready, and until when it is believed. */
  health: {
    engine: string;
    until: number;
    stageIntent: boolean;
    mapHold: boolean;
    /** The run whose shortcut is proven to have ended. Undefined for an engine that does not say. */
    endedShortcut: unknown;
  } | null = null;
  // The local engine's reason for not starting a stage this computer owned. A
  // permanent reason ends the run once the stage is safely back in the queue.
  refusal: { run: string; stage: number; reason: string; permanent: boolean } | null = null;
  /** What the operator sees. */
  label = 'disabled';
  closed = false;

  readyEngine() {
    return this.health && this.health.until > performance.now() ? this.health.engine : null;
  }

  rpc(context: Context, transition: HistoryTransition) {
    const generation = this.readyEngine();
    return context.api
      .dreameHistoryRun(context.access.scope.device, {
        ...(generation ? { generation } : {}),
        ...transition,
      })
      .then(decodeLedger);
  }
}

/** Lets the local engine write for this stage, for less time than the cloud lease still has. */
export async function grantStage(state: RunState, context: Context, run: Run, link: Link, sent: number) {
  const remaining = Math.min(
    5000,
    Date.parse(run.leaseUntil) - Date.parse(run.serverNow) - (performance.now() - sent) - 1000,
  );
  if (remaining < 1500 || state.closed || run.generation !== state.readyEngine())
    throw new Error('Dreame cloud lease expired');
  await context.bridge.grant(link, Date.now() + Math.floor(remaining));
}
