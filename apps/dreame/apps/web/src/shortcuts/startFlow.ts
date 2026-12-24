import type { RefObject } from 'react';
import type {
  NativeShortcutDetail,
  NativeShortcutList,
  Receipt,
  SavedLivingKitchen,
} from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import { stoppableDrying, yieldDrying } from '../dryingYield';
import { nativeShortcutStartCommand } from '../nativeShortcutObservation';
import { waitFor, zoneCommand, zoneHeld, type ZoneStatus } from '../nativeShortcutZone';
import type { NativeShortcutsProps } from './types';

/** What a flow that waits for the hold to appear must see: the newest props and reads. */
export type Latest = Pick<
  NativeShortcutsProps,
  'snapshot' | 'coordinationFresh' | 'canStart' | 'canStartHeld' | 'map' | 'mapReady' | 'run'
> & {
  zoneNow?: ZoneStatus;
  catalogue?: NativeShortcutList;
  details?: NativeShortcutDetail;
  loading: boolean;
  problem?: TextKey;
};
export type StartFlow = {
  latest: RefObject<Latest>;
  refresh: (id: number | undefined) => Promise<boolean>;
  setReceipt: (receipt: TextKey) => void;
  setReceiptReason: (reason?: TextKey) => void;
};

export const startReceipt = (result: Receipt | undefined): TextKey =>
  result?.status === 'verified'
    ? 'nativeStartObserved'
    : result?.status === 'accepted'
      ? 'nativeAccepted'
      : 'nativeUncertain';

// The page owns only live consent. The sealed run owns the start identity and
// recovery. No outcome here, including an exception, authorizes map removal.
export async function startUnderZone(
  { latest, refresh, setReceipt, setReceiptReason }: StartFlow,
  entry: SavedLivingKitchen,
  id: number,
  flight: AbortSignal,
): Promise<TextKey> {
  const before = latest.current.map;
  const apply = before && zoneCommand(before, entry);
  const approved = latest.current.details;
  const stages = approved?.tasks?.length;
  if (!before || !apply || !approved || approved.shortcut.id !== id || !stages) return 'nativeZoneNotApplied';
  const local = latest.current.snapshot.localExecution === true;
  const request = crypto.randomUUID();
  const deadline = performance.now() + 150_000;
  const valid = () => !flight.aborted && !document.hidden && performance.now() < deadline;
  setReceipt('nativeZoneApplying');
  const applied = await latest.current.run({
    ...apply,
    native: { request, shortcutId: id, revision: approved.revision, stages },
  });
  // A refused request already shows its reason at the top of the page.
  if (!applied) return 'nativeZoneNotApplied';
  if (applied.status !== 'submitted') return 'nativeZoneNotConfirmed';
  if (local) return 'localExecutionQueued';
  const hold = applied.id;
  const abandon = async (reason: TextKey): Promise<TextKey> => {
    // The ledger decides whether the exact hold may be cancelled. If this
    // request cannot reach the ledger, its server-side consent deadline
    // independently triggers recovery on an available executor.
    try {
      await latest.current.run({ kind: 'removeMapHold', run: hold });
    } catch {
      /* Reconciled by the executor. */
    }
    return reason;
  };
  const ours = () => {
    const current = latest.current;
    return (
      valid() &&
      current.mapReady &&
      current.map?.id === before.id &&
      !!current.map.revision &&
      current.map.revision !== before.revision &&
      zoneHeld(current.snapshot, current.coordinationFresh, hold)
    );
  };
  // The computer that runs the robot ends a hold it cannot make, so a hold that was
  // seen and is gone again will never be confirmed.
  let seen = false;
  const ended = () => {
    const current = latest.current;
    if (!current.coordinationFresh) return false;
    if (current.snapshot.sharedRun?.id === hold) seen = true;
    return seen && current.snapshot.sharedRun?.id !== hold;
  };
  await waitFor(() => ours() || ended(), 120_000, flight);
  if (!ours())
    return ended() ? 'nativeZoneEnded' : abandon(flight.aborted ? 'nativeZoneCancelled' : 'nativeZoneNotConfirmed');
  const read = await refresh(id);
  const finalStart = () => {
    const current = latest.current;
    if (
      !ours() ||
      current.loading ||
      current.problem ||
      !current.canStartHeld ||
      current.details?.revision !== approved.revision
    )
      return;
    return nativeShortcutStartCommand(current.catalogue, current.details, id, current.map);
  };
  const ready = read && (await waitFor(() => !!finalStart(), 20_000, flight));
  const start = ready && finalStart();
  if (!start) return abandon('nativeZoneCancelled');
  let refused = false;
  try {
    const result = await latest.current.run(
      { ...start, holdRun: hold, stages },
      {
        request,
        refused: reason => {
          refused = true;
          setReceiptReason(reason);
        },
      },
    );
    if (refused) return abandon('nativeZoneRefused');
    return result?.status === 'verified' || result?.status === 'accepted'
      ? startReceipt(result)
      : 'nativeZoneStartUnconfirmed';
  } catch {
    return 'nativeZoneStartUnconfirmed';
  }
}

// The approval covered the shortcut, its zone and the end of the drying. Anything that changed
// while the drying was stopping ends the start; the zone is never dropped without asking.
export async function stopDryingFirst(
  { latest, refresh, setReceipt }: StartFlow,
  id: number,
  approvedZone: ZoneStatus,
  hold: string | undefined,
  flight: AbortSignal,
): Promise<TextKey | ReturnType<typeof nativeShortcutStartCommand>> {
  const approved = latest.current.details;
  const drying = () => stoppableDrying(latest.current.snapshot);
  const free = () => {
    const current = latest.current;
    return (
      !document.hidden &&
      current.mapReady &&
      current.zoneNow === approvedZone &&
      (hold ? current.canStartHeld && current.snapshot.sharedRun?.id === hold : current.canStart)
    );
  };
  setReceipt('nativeStoppingDrying');
  const outcome = await yieldDrying({
    stop: () => latest.current.run({ kind: 'stopDry' }),
    drying,
    ready: free,
    signal: flight,
  });
  if (outcome === 'stopFailed') return 'nativeDryingNotStopped';
  if (outcome === 'notReady')
    return approvedZone === 'ready' && !flight.aborted ? 'nativeDryingZoneUnavailable' : 'nativeDryingStartCancelled';
  const start = () => {
    const current = latest.current;
    return free() && !current.loading && !current.problem && approved && current.details?.revision === approved.revision
      ? nativeShortcutStartCommand(current.catalogue, current.details, id, current.map)
      : undefined;
  };
  return (
    ((await refresh(id)) && (await waitFor(() => !!start(), 20_000, flight)) && start()) || 'nativeDryingStartCancelled'
  );
}
