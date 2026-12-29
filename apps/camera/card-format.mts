// Whether a camera really formatted its card. It answers the request at once with "accepted", also when it then does
// nothing. Only the card tells: what it holds afterwards against what it held when the request was made.
import type { CameraObservations } from './device-observations.mts';

/**
 * `formatted` is proven by the card. `unchanged` means that the camera still reports the former content, or the
 * former fault. A card that held almost nothing proves neither: `wasEmpty`.
 */
export type FormatOutcome = 'formatted' | 'unchanged' | 'wasEmpty' | 'formatting' | 'unknown';

const usedSpace = ({ sdTotalKiB, sdFreeKiB }: CameraObservations) =>
  sdTotalKiB === undefined || sdFreeKiB === undefined ? undefined : sdTotalKiB - sdFreeKiB;

/** A formatted card holds its own tables, and what was recorded since. */
const emptyShare = 0.02;
const faults: readonly unknown[] = ['fault', 'uninitialized', 'incompatible'];

/** Judges the readings that follow a request to format a card that was read as `before`. */
export function formatEvidence(before: CameraObservations) {
  const held = usedSpace(before);
  const wasFaulty = faults.includes(before.sdStatus);
  const wasEmpty = held !== undefined && held < before.sdTotalKiB! * emptyShare;
  let worked = false;
  let last: CameraObservations | undefined;
  return {
    /** Takes one reading, or none when the camera did not answer. Returns true once the format is proven. */
    add(reading: CameraObservations | undefined) {
      last = reading;
      if (reading?.sdStatus === 'formatting') worked = true;
      const holds = reading && usedSpace(reading);
      if (holds === undefined) return false;
      // A recording that replaces old ones never empties half of a card.
      if (held === undefined) return wasFaulty || worked;
      return holds < held / 2 || (wasEmpty && worked);
    },
    /** What can be said when no reading proved it. */
    conclude(): FormatOutcome {
      if (last?.sdStatus === 'formatting') return 'formatting';
      if (held === undefined) return wasFaulty && faults.includes(last?.sdStatus) ? 'unchanged' : 'unknown';
      if (!last || usedSpace(last) === undefined) return 'unknown';
      return wasEmpty ? 'wasEmpty' : 'unchanged';
    },
  };
}

type Follow = {
  read: () => Promise<CameraObservations | undefined>;
  signal: AbortSignal;
  /** Each reading as it arrives, for the screen. */
  seen?: (reading: CameraObservations) => void;
  interval?: number;
  limit?: number;
};

/** Reads the card until the format is proven or the time is over. It only reads: nothing is sent again. */
export async function followFormat(
  before: CameraObservations,
  { read, signal, seen, interval = 5000, limit = 120_000 }: Follow,
): Promise<FormatOutcome> {
  const evidence = formatEvidence(before);
  const ends = performance.now() + limit;
  while (performance.now() + interval <= ends) {
    await pause(interval, signal);
    const reading = await read().catch(() => undefined);
    signal.throwIfAborted();
    if (reading) seen?.(reading);
    if (evidence.add(reading)) return 'formatted';
  }
  return evidence.conclude();
}

function pause(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const stopped = () => {
      clearTimeout(timer);
      reject(signal.reason as Error);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stopped);
      resolve();
    }, milliseconds);
    signal.addEventListener('abort', stopped, { once: true });
  });
}
