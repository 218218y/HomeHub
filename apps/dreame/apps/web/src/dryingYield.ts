import type { Receipt, Snapshot } from '../../../packages/api-contracts/index.ts';
import { waitFor } from './nativeShortcutZone.ts';

// Pad drying is the one station activity that may be given up for another one: the robot is
// parked, no cleaning is in progress, and stopping it is an ordinary verified command. The person
// approves once; the drying is stopped first and what they asked for is sent only after the robot
// reports that it is free. Washing, emptying and cleaning are never ended this way.

/** The pads are drying and the robot offers to stop it. */
export function stoppableDrying(snapshot: Snapshot): boolean {
  return (
    snapshot.phase === 'stationBusy' &&
    snapshot.stationStatus === 'stationDrying' &&
    snapshot.station.includes('stopDry') &&
    snapshot.cleaningJob !== true
  );
}

/** `stopFailed`: the drying was not seen to stop. `notReady`: it stopped, but the next step never became possible. */
export type DryingYield = 'ready' | 'stopFailed' | 'notReady';

/**
 * Stops the drying and waits until `ready` holds. The computer that runs the robot reports itself
 * available only after the robot is free, and another computer learns of it up to half a minute
 * later, so the second wait is longer than the first. Sends nothing but the stop.
 */
export async function yieldDrying(input: {
  stop: () => Promise<Receipt | undefined>;
  drying: () => boolean;
  ready: () => boolean;
  signal?: AbortSignal;
  stopLimitMs?: number;
  readyLimitMs?: number;
  stepMs?: number;
}): Promise<DryingYield> {
  const { stop, drying, ready, signal, stopLimitMs = 20_000, readyLimitMs = 75_000, stepMs } = input;
  // It may have finished by itself while the question was on screen.
  if (drying() && !(await stop())) return 'stopFailed';
  if (!(await waitFor(() => !drying(), stopLimitMs, signal, stepMs))) return drying() ? 'stopFailed' : 'notReady';
  return (await waitFor(() => !drying() && ready(), readyLimitMs, signal, stepMs)) ? 'ready' : 'notReady';
}
