import { useEffect, useRef, useState, type RefObject } from 'react';
import type { Ask } from '../../../../../../shared/ui/react/useConfirmation.tsx';
import type { NativeShortcutDetail } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import { nativeShortcutStartCommand } from '../nativeShortcutObservation';
import { startReceipt, startUnderZone, stopDryingFirst, type Latest } from './startFlow';
import type { NativeShortcutsProps } from './types';
import type { useShortcutCatalogue } from './useShortcutCatalogue';
import type { useShortcutEditing } from './useShortcutEditing';
import type { useShortcutZone } from './useShortcutZone';

/** Starting and stopping a shortcut, and what the last start or stop came to. */
export function useShortcutStart({
  device,
  map,
  mapReady,
  canStart,
  canStartHeld,
  canYield,
  canStop,
  snapshot,
  coordinationFresh,
  run,
  t,
  agree,
  reads,
  zones,
  editing,
  details,
  starting,
  setStarting,
  activeStart,
}: NativeShortcutsProps & {
  agree: Ask;
  reads: ReturnType<typeof useShortcutCatalogue>;
  zones: ReturnType<typeof useShortcutZone>;
  editing: ReturnType<typeof useShortcutEditing>;
  details?: NativeShortcutDetail;
  starting: boolean;
  setStarting: (starting: boolean) => void;
  activeStart: RefObject<boolean>;
}) {
  const { selection, catalogue, loading, problem, activeRead, refresh } = reads;
  const { zoneNow, zone, heldZone, startable } = zones;
  const { draft, writing, activeWrite } = editing;
  const [receipt, setReceipt] = useState<TextKey>();
  const [receiptReason, setReceiptReason] = useState<TextKey>();
  // The one start flow that may be waiting for a hold; closed when this page goes away.
  const startFlight = useRef<AbortController | undefined>(undefined);
  const latest = useRef<Latest>({ snapshot, coordinationFresh, canStart, canStartHeld, mapReady, run, loading: false });
  const flow = { latest, refresh, setReceipt, setReceiptReason };

  useEffect(() => {
    const cancel = () => startFlight.current?.abort();
    window.addEventListener('pagehide', cancel);
    return () => {
      cancel();
      window.removeEventListener('pagehide', cancel);
    };
  }, [device, snapshot.runtimeGeneration]);

  latest.current = {
    snapshot,
    coordinationFresh,
    canStart,
    canStartHeld,
    run,
    map,
    mapReady,
    zoneNow,
    catalogue,
    details,
    loading,
    problem,
  };
  const command = mapReady ? nativeShortcutStartCommand(catalogue, details, selection, map) : undefined;
  const waitingForLedger = snapshot.coordinationArmed === true && !coordinationFresh;
  const permitted =
    !!command && !waitingForLedger && !loading && !problem && startable && !starting && !writing && !draft;
  const nativeWork =
    catalogue?.shortcuts.some(item => item.activity === 'running') === true ||
    Boolean(snapshot.sharedRun?.mapHold && snapshot.workActive);
  const canStopShortcut = canStop && !catalogue?.writePending && (catalogue?.startBlocked || nativeWork);

  // What a stop would end now. The page goes on while the question is open, so the answer ends only
  // the run that was asked about, and only while it may still be stopped.
  const stoppable = canStopShortcut ? { run: snapshot.sharedRun?.id } : undefined;
  const newestStoppable = useRef(stoppable);
  newestStoppable.current = stoppable;
  async function agreeToStop() {
    if (!(await agree(t('nativeStopConfirm')))) return false;
    const now = newestStoppable.current;
    if (now && now.run === stoppable?.run && !document.hidden && !activeStart.current && !activeWrite.current)
      return true;
    setReceiptReason(undefined);
    setReceipt('runChanged');
    return false;
  }

  async function runShortcut(action: 'start' | 'stop') {
    if (document.hidden || (action === 'start' && activeRead.current) || activeStart.current || activeWrite.current)
      return;
    let request = action === 'start' ? permitted && command : canStopShortcut && { kind: 'stop' as const };
    if (!request) return;
    // The zone was asked for (it is on by default) but cannot be applied now: the shortcut
    // starts on the map as it is only when the person says so for this start.
    // A start is approved in the confirmation dialog, which states what happens to the zone.
    const underZone = action === 'start' && zoneNow === 'ready' ? zone : undefined;
    if (action === 'stop' && !(await agreeToStop())) return;
    activeStart.current = true;
    setStarting(true);
    setReceiptReason(undefined);
    setReceipt(action === 'start' ? 'nativeSending' : 'stopRequested');
    const flight = new AbortController();
    startFlight.current = flight;
    try {
      if (request.kind === 'startNativeShortcut' && canYield) {
        const next = await stopDryingFirst(flow, request.shortcutId, zoneNow, heldZone, flight.signal);
        if (typeof next !== 'object') {
          setReceipt(next);
          return;
        }
        request = next;
        setReceipt('nativeSending');
      }
      if (action === 'start' && heldZone && request.kind === 'startNativeShortcut') {
        // Naming the hold lets the engine refuse if that zone is no longer the one on the map.
        let refused = false;
        const result = await latest.current.run(
          { ...request, holdRun: heldZone, ...(details?.tasks ? { stages: details.tasks.length } : {}) },
          {
            request: crypto.randomUUID(),
            refused: reason => {
              refused = true;
              setReceiptReason(reason);
            },
          },
        );
        setReceipt(refused ? 'nativeHeldRefused' : startReceipt(result));
      } else if (underZone)
        setReceipt(
          await startUnderZone(
            flow,
            underZone,
            request.kind === 'startNativeShortcut' ? request.shortcutId : 0,
            flight.signal,
          ),
        );
      else {
        const result = await latest.current.run(request);
        setReceipt(
          action === 'stop' ? (result?.status === 'verified' ? 'verified' : 'stopUnconfirmed') : startReceipt(result),
        );
      }
    } catch {
      setReceipt(action === 'start' ? 'nativeUncertain' : 'stopUnconfirmed');
    } finally {
      if (startFlight.current === flight) startFlight.current = undefined;
      if (!document.hidden && !flight.signal.aborted) await refresh(selection);
      activeStart.current = false;
      setStarting(false);
    }
  }

  return {
    receipt,
    setReceipt,
    receiptReason,
    setReceiptReason,
    startFlight,
    waitingForLedger,
    permitted,
    nativeWork,
    canStopShortcut,
    runShortcut,
  };
}
