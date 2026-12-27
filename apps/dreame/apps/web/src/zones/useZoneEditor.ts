import { useRef, useState } from 'react';
import type { Ask } from '../../../../../../shared/ui/react/useConfirmation.tsx';
import type { Bounds, SavedLivingKitchen } from '../../../../packages/api-contracts';
import { decodeLivingKitchenPreview } from '../../../../packages/api-contracts/decode';
import { ApiError, read } from '../api';
import type { PlanZonesProps } from './types';
import type { ZoneRecords } from './useZoneRecords';
import type { ZoneRun } from './useZoneRun';

/** The zone being drawn or changed, and saving or deleting its definition. */
export function useZoneEditor(
  { map, csrf, t, setOpen }: PlanZonesProps,
  records: ZoneRecords,
  { locked, owner, sharedHold }: ZoneRun,
  ask: Ask,
) {
  const { endpoint, setSaved, setProblem, setNotice, inFlight, exclusive } = records;
  const [editing, setEditing] = useState<SavedLivingKitchen>();
  const [name, setName] = useState('');
  const [bounds, setBounds] = useState<Bounds>();
  const [margin, setMargin] = useState('0');
  const [drawing, setDrawing] = useState(false);

  function choose(entry?: SavedLivingKitchen) {
    setEditing(entry);
    setName(entry?.name ?? '');
    setBounds(entry?.calibration.tableExclusion);
    setMargin(String(entry?.calibration.marginMm ?? 0));
    setDrawing(!entry);
    setProblem(undefined);
    setNotice(undefined);
    setOpen(true);
  }
  async function changeDefinition(body: object) {
    if (locked || inFlight.current) return;
    await exclusive(async () => {
      try {
        const result = await read(endpoint, decodeLivingKitchenPreview, 'POST', body, csrf);
        setSaved(result.saved);
        setNotice('zoneSaved');
        setOpen(false);
      } catch (error) {
        setProblem(
          error instanceof ApiError && error.status === 422
            ? 'zoneInvalidGeometry'
            : error instanceof ApiError && error.status === 409
              ? 'zoneEditConflict'
              : 'planLoadFailed',
        );
      }
    });
  }
  /** A zone that is on the map, or may be, keeps its definition. */
  const definitionLocked = (entry: SavedLivingKitchen) => locked || owner(entry) || Boolean(sharedHold);
  // The page goes on while the question is open, so the newest render decides after the answer.
  const newest = useRef({ definitionLocked, changeDefinition });
  newest.current = { definitionLocked, changeDefinition };
  async function remove(entry: SavedLivingKitchen) {
    if (definitionLocked(entry) || !(await ask(`${t('zoneDelete')} ${entry.name}?`))) return;
    if (newest.current.definitionLocked(entry)) setProblem('zoneEditConflict');
    else await newest.current.changeDefinition({ action: 'remove', id: entry.id, expected: entry });
  }
  const clearance = margin === '' ? NaN : Number(margin);
  const marginValid = Number.isInteger(clearance) && clearance >= 0 && clearance <= 65535;
  const expanded: Bounds | undefined =
    bounds && marginValid
      ? [bounds[0] - clearance, bounds[1] - clearance, bounds[2] + clearance, bounds[3] + clearance]
      : undefined;
  const fits =
    !!map &&
    !!expanded &&
    expanded[2] - expanded[0] >= 100 &&
    expanded[3] - expanded[1] >= 100 &&
    expanded[0] >= map.bounds[0] &&
    expanded[1] >= map.bounds[1] &&
    expanded[2] <= map.bounds[2] &&
    expanded[3] <= map.bounds[3];
  const editLocked = editing ? definitionLocked(editing) : locked;
  const clear = () => {
    setBounds(undefined);
    setDrawing(true);
  };

  return {
    editing,
    name,
    setName,
    bounds,
    setBounds,
    margin,
    setMargin,
    drawing,
    setDrawing,
    clearance,
    marginValid,
    expanded,
    fits,
    editLocked,
    clear,
    choose,
    changeDefinition,
    definitionLocked,
    remove,
  };
}
