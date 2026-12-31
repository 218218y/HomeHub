import type { Snapshot } from '../../../../packages/api-contracts/index.ts';
import type { TextKey } from '../../../../packages/i18n';

type State = {
  snapshot: Pick<Snapshot, 'sharedRun' | 'workActive'>;
  readOnly?: boolean;
  mapReady: boolean;
  /** Something owns the map, and whether it is a run or a held area of this computer. */
  active: boolean;
  local: boolean;
  /** The saved areas and the state of the run were read. */
  known: boolean;
  runReadFailed: boolean;
  /** The chosen area fits this map, and is not already a permanent no-go. */
  fits: boolean;
  covered: boolean;
  coordinated: boolean;
  coordinationKnown: boolean;
  canHold: boolean;
};

/** The one reason why the area cannot be added now: what the person has to know first. */
export function zoneBlocked(state: State): TextKey | undefined {
  if (state.readOnly) return 'viewOnlyAccount';
  if (!state.mapReady) return 'planActiveMap';
  // A run of this computer is told by its own status line, with its own way to stop it.
  if (state.local) return undefined;
  if (state.snapshot.sharedRun) return 'activeRunConflict';
  if (state.active) return 'zoneAwaitingRecovery';
  if (!state.fits) return 'zoneInvalidGeometry';
  if (state.covered) return 'planRestrictionPermanent';
  if (state.runReadFailed) return 'zoneReadFailed';
  if (!state.known) return undefined;
  if (state.snapshot.workActive === true) return 'zoneRobotBusy';
  if (state.coordinated && !state.canHold)
    return state.coordinationKnown ? 'mapHoldUnavailable' : 'mapHoldCoordinationReconnect';
  return 'zoneWaitingIdle';
}
