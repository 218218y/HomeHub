import type { Bounds, Command, SavedLivingKitchen, Snapshot } from '../../../../packages/api-contracts/index.ts';
import type { TextKey } from '../../../../packages/i18n';
import { directIndependentCommand, type PassCount, type PassScope } from '../cleaningPassPlan.ts';
import { stoppableDrying } from '../dryingYield.ts';
import type { RobotAccess, RobotState } from './robotState.ts';

export type CleaningSelection = {
  scope: PassScope;
  rooms: number[];
  zones: Bounds[];
  passes?: number;
  sweepPasses: PassCount;
  mopPasses: PassCount;
  independent: boolean;
  selectedArea?: SavedLivingKitchen;
};

/** The floor on screen, and whether it may be used for a command. */
export type PlanMap = { id: string; revision: string; usable: boolean };

type Input = {
  snapshot: Snapshot;
  demo: boolean;
  robot: RobotState;
  access: RobotAccess;
  map: PlanMap;
  selection: CleaningSelection;
  flight: { pending: boolean; stopping: boolean };
};

/** What Start would send for the present selection, and which controls are open. Decides only; sends nothing. */
export function cleaningPlan(input: Input) {
  const { snapshot, demo, robot, access, map, selection, flight } = input;
  const { scope, rooms, zones, sweepPasses, mopPasses, independent, selectedArea } = selection;
  const { inactive, canCancel, mapHold, heldNative, exclusionBusy, coordinationFresh, geniusActive } = robot;
  const { jobAction, scopeLocked } = robot;
  const { canControl, canStop } = access;
  const flying = flight.pending || flight.stopping;
  const disabled = flying || exclusionBusy || !canControl;
  const readyScope =
    scope === 'all' || (!geniusActive && map.usable && (scope === 'rooms' ? rooms.length > 0 : zones.length > 0));
  const localExecution = !demo && snapshot.localExecution === true;
  const { directPassCommand, needsPlanExecution, planReady, plannedCommand } = separatePlan(input, {
    readyScope,
    localExecution,
  });
  const coordinatedCommand = planReady ? plannedCommand : undefined;
  // Separate passes start only on a free robot. While the pads are drying no computer reports
  // itself ready for them, so that is checked again after the drying has stopped.
  const drying = stoppableDrying(snapshot);
  const canYield = !demo && drying && !disabled && (!mapHold || heldNative);
  const yieldStart =
    canYield &&
    readyScope &&
    (!independent ||
      Boolean(
        directPassCommand ||
        (plannedCommand && (localExecution || (coordinationFresh && snapshot.coordinatedPlansAvailable === true))),
      ));
  const scopeNeedsStop = scopeLocked || (demo && Boolean(jobAction));
  return {
    independent,
    readyScope,
    directPassCommand,
    needsPlanExecution,
    planReady,
    coordinatedCommand,
    localExecution,
    drying,
    canYield,
    yieldStart,
    // The approval to stop the drying holds only for the cleaning that was on screen.
    startProgram: JSON.stringify([
      map.id,
      scope,
      rooms,
      zones,
      snapshot.mode,
      selection.passes,
      sweepPasses,
      mopPasses,
      selectedArea ?? null,
    ]),
    startReady:
      !disabled && inactive && readyScope && (!independent || Boolean(directPassCommand ?? coordinatedCommand)),
    canStart:
      Boolean(jobAction) ||
      (!scopeLocked &&
        (needsPlanExecution
          ? Boolean(coordinatedCommand) && inactive
          : independent
            ? Boolean(directPassCommand) && inactive
            : inactive || canCancel) &&
        readyScope) ||
      yieldStart,
    disabled,
    jobDisabled: flying || !canControl || (exclusionBusy && !robot.busyRunPausable),
    // Most settings of the robot do not touch the job, and change while it runs, also a shared one.
    anySettingDisabled: flying || !canControl,
    jobSettingsOpen: inactive && !exclusionBusy && !mapHold,
    settingsDisabled: disabled || Boolean(mapHold) || (!inactive && !canCancel),
    levelsDisabled: disabled || (mapHold ? !inactive : !inactive && !canCancel),
    stopDisabled: !canStop || flight.stopping,
    scopeNeedsStop,
    scopeChangeAvailable: !disabled && canCancel && canStop,
    canChooseArea:
      independent &&
      !mapHold &&
      inactive &&
      (localExecution ||
        (!demo && snapshot.coordinationArmed === true && coordinationFresh && snapshot.regularAreaReady === true)),
  };
}

// Separate sweeping and mopping counts: one native command when it can express them, otherwise
// a plan that a computer of the home carries out.
function separatePlan(
  { snapshot, demo, robot, map, selection }: Input,
  { readyScope, localExecution }: { readyScope: boolean; localExecution: boolean },
) {
  const { scope, rooms, zones, sweepPasses, mopPasses, independent, selectedArea } = selection;
  const { geniusActive } = robot;
  const directPassCommand =
    independent && !selectedArea && (demo || snapshot.independentNativePassGuard === true) && map.usable
      ? directIndependentCommand({
          scope,
          mode: snapshot.mode,
          sweep: sweepPasses,
          mop: mopPasses,
          mapId: map.id,
          mapRevision: map.revision,
          rooms,
          zones,
          customized: snapshot.deviceSettings?.customizedCleaning,
          geniusActive,
        })
      : undefined;
  const armed = !demo && snapshot.coordinationArmed === true;
  const needsPlanExecution = (armed || localExecution) && independent && !directPassCommand;
  const planReady =
    localExecution ||
    (robot.coordinationFresh &&
      snapshot.coordinatedPlansAvailable === true &&
      snapshot.coordinatedPlansReady === true &&
      (!selectedArea || snapshot.regularAreaReady === true));
  const plannedCommand: Command | undefined =
    needsPlanExecution &&
    !robot.mapHold &&
    snapshot.mode &&
    map.id &&
    map.revision &&
    map.usable &&
    readyScope &&
    snapshot.deviceSettings?.customizedCleaning === false &&
    !geniusActive
      ? {
          kind: 'coordinatedClean',
          floor: map.id,
          plan: {
            mode: snapshot.mode,
            mapRevision: map.revision,
            sweepPasses,
            mopPasses,
            ...(selectedArea ? { area: selectedArea } : {}),
            target: scope === 'rooms' ? { scope, rooms } : scope === 'zone' ? { scope, zones } : { scope },
          },
        }
      : undefined;
  return { directPassCommand, needsPlanExecution, planReady, plannedCommand };
}

export type CleaningPlan = ReturnType<typeof cleaningPlan>;

/**
 * One line that says what Start will do with the separate counts, or what is missing.
 * Coordination problems are reported once, next to Start.
 */
export function separateStatus(
  plan: CleaningPlan,
  robot: RobotState,
  selection: CleaningSelection,
  snapshot: Snapshot,
  demo: boolean,
): TextKey | undefined {
  const { scope, rooms, zones, selectedArea } = selection;
  if (!plan.independent || robot.jobAction) return undefined;
  if (scope === 'rooms' && !rooms.length) return 'independentSelectRooms';
  if (scope === 'zone' && !zones.length) return 'independentSelectZone';
  if (plan.directPassCommand) return 'independentDirect';
  if (plan.coordinatedCommand) return plan.localExecution ? 'independentLocal' : 'coordinatedStart';
  if (plan.needsPlanExecution && robot.mapHold) return 'independentHeldArea';
  if (!plan.localExecution && selectedArea && snapshot.regularAreaReady !== true) return 'mapHoldUnavailable';
  if (plan.needsPlanExecution) return undefined;
  return demo ? 'independentDemo' : 'independentNeedsCoordination';
}

/** Why Start waits, or what it does first. */
export function startNotice(
  plan: CleaningPlan,
  robot: RobotState,
  selection: CleaningSelection,
  snapshot: Snapshot,
): TextKey | undefined {
  if (plan.yieldStart) return 'startStopsDrying';
  if (!plan.needsPlanExecution || robot.jobAction || robot.sharedRun) return undefined;
  if (!plan.localExecution && !robot.coordinationFresh) return 'coordinatedStatusStale';
  if (!plan.localExecution && !plan.planReady && !selection.selectedArea) return 'coordinatedWaitingExecutor';
  const customized = snapshot.deviceSettings?.customizedCleaning;
  if (customized === true) return 'coordinatedCustomizedOn';
  return customized !== false || robot.geniusActive ? 'coordinatedSettingsUnavailable' : undefined;
}
