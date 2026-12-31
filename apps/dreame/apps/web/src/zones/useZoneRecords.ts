import { useEffect, useRef, useState } from 'react';
import type { SavedLivingKitchen } from '../../../../packages/api-contracts';
import { decodeExclusionRun, decodeSavedLivingKitchen } from '../../../../packages/api-contracts/decode';
import type { TextKey } from '../../../../packages/i18n';
import { read } from '../api';

export type RunState = ReturnType<typeof decodeExclusionRun>;

/**
 * The saved zones and the zone's run, as the engine reports them every few seconds. One change runs at
 * a time, and a report that was asked for before or during a change never replaces what the change found.
 */
export function useZoneRecords(device: string, floor: string, exclusionBusy: boolean | undefined) {
  const base = `/devices/${encodeURIComponent(device)}/maps/${encodeURIComponent(floor)}`;
  const endpoint = `${base}/exclusion-plans`;
  const runEndpoint = `${base}/exclusion-run`;
  const [saved, setSaved] = useState<SavedLivingKitchen[]>();
  const [runState, setRunState] = useState<RunState>();
  // One lost answer is asked again within seconds. Only a second one in a row is worth telling.
  const [missedReads, setMissedReads] = useState(0);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<TextKey>();
  const [notice, setNotice] = useState<TextKey>();
  const inFlight = useRef(false);
  const generation = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const version = generation.current;
      try {
        const entries = await read(endpoint, decodeSavedLivingKitchen, 'GET', undefined, undefined, controller.signal);
        if (!controller.signal.aborted && !inFlight.current && version === generation.current) {
          setSaved(entries);
          setProblem(old => (old === 'planLoadFailed' ? undefined : old));
        }
      } catch {
        if (!controller.signal.aborted && !inFlight.current && version === generation.current)
          setProblem('planLoadFailed');
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 3000);
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [endpoint]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const version = generation.current;
      try {
        const state = await read(runEndpoint, decodeExclusionRun, 'GET', undefined, undefined, controller.signal);
        if (!controller.signal.aborted && !inFlight.current && version === generation.current) {
          setRunState(state);
          setMissedReads(0);
        }
      } catch {
        if (!controller.signal.aborted && !inFlight.current && version === generation.current) {
          setRunState(undefined);
          setMissedReads(count => count + 1);
        }
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 3000);
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [runEndpoint, exclusionBusy]);

  async function exclusive(change: () => Promise<void>) {
    inFlight.current = true;
    generation.current++;
    setBusy(true);
    setProblem(undefined);
    setNotice(undefined);
    try {
      await change();
    } finally {
      generation.current++;
      inFlight.current = false;
      setBusy(false);
    }
  }
  return {
    endpoint,
    runEndpoint,
    runReadFailed: missedReads > 1,
    saved,
    setSaved,
    runState,
    setRunState,
    busy,
    setBusy,
    problem,
    setProblem,
    notice,
    setNotice,
    inFlight,
    exclusive,
  };
}
export type ZoneRecords = ReturnType<typeof useZoneRecords>;
