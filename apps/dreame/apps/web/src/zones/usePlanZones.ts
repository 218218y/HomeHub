import { useEffect, useState } from 'react';
import type { SavedLivingKitchen } from '../../../../packages/api-contracts';
import { useQuestion } from '../useQuestion';
import type { PlanZonesProps } from './types';
import { useZoneEditor } from './useZoneEditor';
import { useZoneRecords } from './useZoneRecords';
import { useZoneRun } from './useZoneRun';

/** Everything the temporary zone card shows and does. Each part keeps its own state; this joins them. */
export function usePlanZones(props: PlanZonesProps) {
  const { device, floor, snapshot, selectedArea, chooseArea, run } = props;
  const records = useZoneRecords(device, floor, snapshot.exclusionBusy);
  const { saved, setProblem } = records;
  const zone = useZoneRun(props, records);
  const { sharedHold, current, applied, yields, perform } = zone;
  const { ask, confirmation } = useQuestion(props.t);
  const editor = useZoneEditor(props, records, zone, ask);
  const { choose } = editor;
  const [optionsOpen, setOptionsOpen] = useState(false);
  // The zone waiting for approval to stop the drying.
  const [dryingZone, setDryingZone] = useState<SavedLivingKitchen>();

  useEffect(() => {
    if (selectedArea && saved && !saved.some(entry => JSON.stringify(entry) === JSON.stringify(selectedArea))) {
      chooseArea(undefined);
      setProblem('zoneEditConflict');
    }
  }, [saved, selectedArea, chooseArea, setProblem]);

  function toggle() {
    if (sharedHold)
      void run({
        kind: snapshot.sharedRun!.nativeHoldControl ? 'removeMapHold' : 'coordinatedStop',
        run: snapshot.sharedRun!.id,
      });
    else if (current && applied) void perform(current, 'remove');
    else if (current && yields) setDryingZone(current);
    else if (current) void perform(current, 'apply');
    else if (saved?.length) setOptionsOpen(true);
    else choose();
  }

  return {
    ...props,
    ...records,
    ...zone,
    ...editor,
    confirmation,
    optionsOpen,
    setOptionsOpen,
    dryingZone,
    setDryingZone,
    toggle,
  };
}
export type PlanZonesModel = ReturnType<typeof usePlanZones>;
