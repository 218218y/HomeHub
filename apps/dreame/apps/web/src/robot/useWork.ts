import { useEffect, useRef, useState } from 'react';
import type { Command, Snapshot } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import { cleaningZoneCommand } from '../cleaningZones';
import { yieldDrying } from '../dryingYield';
import type { Scope } from '../MapView';
import type { CleaningPlan, PlanMap } from './cleaningPlan';
import type { RobotState } from './robotState';
import type { CleaningDraft } from './useCleaningDraft';
import { bindStop, type Flights, type RunCommand } from './useCommands';
import type { RobotView } from './useRobotView';

export type Confirmation =
  | { kind: 'command'; data: Command; deviceId?: string; interrupt: boolean }
  | { kind: 'drying'; deviceId?: string; program: string }
  | { kind: 'scope'; value: Scope; deviceId?: string; demo: boolean; reportedScope?: Scope | null; runId?: string };

type Input = {
  snapshot: Snapshot;
  demo: boolean;
  robot: RobotState;
  robotView: RobotView;
  flights: Flights;
  draft: CleaningDraft;
  plan: CleaningPlan;
  map: PlanMap;
  hasMap: boolean;
  command: RunCommand;
  ask: (text: TextKey) => Promise<boolean>;
};

/** Starting, replacing and ending work, with the question that comes before each step that interrupts. */
export function useWork(input: Input) {
  const { snapshot, demo, robot, robotView, flights, draft, plan, hasMap, command } = input;
  const { view, visit, setNotice } = robotView;
  const { sharedRun, scopeLocked, jobAction } = robot;
  const { scopeNeedsStop } = plan;
  const deviceId = snapshot.device?.id;
  const displayedScope = scopeLocked ? snapshot.cleaningScope : draft.scope;
  const [confirmation, setConfirmation] = useState<Confirmation>();
  useEffect(() => setConfirmation(undefined), [view]);

  function requestChange(request: Command, interrupt = robot.active) {
    const data = bindStop(request, robot);
    const stop = data.kind === 'stop' || data.kind === 'coordinatedStop';
    if (stop ? snapshot.phase === 'stationBusy' : interrupt)
      setConfirmation({ kind: 'command', data, deviceId, interrupt: !stop });
    else void command(data);
  }
  function controlJob(action: 'pause' | 'resume') {
    return command(
      robot.durableControl && sharedRun
        ? { kind: action === 'pause' ? 'coordinatedPause' : 'coordinatedResume', run: sharedRun.id }
        : { kind: action },
    );
  }
  const start = useStart(input, requestChange);
  const startLabel: TextKey = jobAction ?? (robot.active ? 'startNew' : 'start');

  function canSelectScope(value: Scope) {
    if (flights.pending || flights.stopping || (value !== 'all' && !hasMap)) return false;
    return !scopeNeedsStop || (plan.scopeChangeAvailable && value !== displayedScope);
  }
  function requestScopeChange(value: Scope) {
    if (!canSelectScope(value) || value === displayedScope) return;
    if (scopeNeedsStop)
      setConfirmation({ kind: 'scope', value, deviceId, demo, reportedScope: displayedScope, runId: sharedRun?.id });
    else draft.selectScope(value);
  }
  // Revalidate at confirmation time: telemetry can change while the dialog is open.
  function confirmationAllowed(asked: Confirmation) {
    if (asked.kind === 'command') return asked.interrupt ? !plan.disabled : !plan.stopDisabled;
    if (asked.kind === 'scope')
      return (
        asked.deviceId === deviceId &&
        asked.demo === demo &&
        asked.runId === sharedRun?.id &&
        canSelectScope(asked.value) &&
        (scopeNeedsStop ? displayedScope === asked.reportedScope : robot.inactive && !plan.disabled)
      );
    // The drying may also have ended by itself while the question was open.
    return (
      asked.deviceId === deviceId &&
      asked.program === plan.startProgram &&
      !start.yielding &&
      (plan.yieldStart || plan.startReady)
    );
  }
  async function confirmWork() {
    if (!confirmation || confirmation.deviceId !== deviceId || !confirmationAllowed(confirmation)) return;
    setConfirmation(undefined);
    if (confirmation.kind === 'drying') return start.afterDrying(confirmation.program);
    if (confirmation.kind === 'command') {
      if (confirmation.data.kind === 'stop' && sharedRun && !robot.heldNativeStop) setNotice('runChanged');
      else await command(confirmation.data, confirmation.interrupt);
      return;
    }
    if (!scopeNeedsStop) {
      draft.selectScope(confirmation.value);
      return;
    }
    const asked = visit();
    // No new task is submitted here. The bridge verifies the stop before we
    // update the independent next-job draft; live telemetry still owns the map.
    const receipt = await command({ kind: 'stop' });
    if (receipt?.status === 'verified' && visit() === asked) draft.selectScope(confirmation.value);
  }
  // The page goes on while a question is open, so the newest render decides what the answer may do.
  const canVerifyStop = (run: string, ended: boolean) =>
    snapshot.shortcutReview === true &&
    sharedRun?.id === run &&
    robot.heldNativeStop &&
    robot.inactive === ended &&
    !plan.stopDisabled;
  const newest = useRef({ canVerifyStop, command });
  newest.current = { canVerifyStop, command };
  async function askAndVerifyStop(run: string) {
    const asked = visit();
    const ended = robot.inactive;
    const question = ended ? 'verifyShortcutEndConfirm' : 'verifyShortcutStopConfirm';
    if (!canVerifyStop(run, ended) || !(await input.ask(question)) || visit() !== asked) return;
    if (newest.current.canVerifyStop(run, ended)) await newest.current.command({ kind: 'stop' }, false, undefined, run);
    else setNotice('runChanged');
  }
  // The same command checks a robot that already stands idle, where there is nothing left to stop.
  const verifyShortcutStop: { label: TextKey; ask: (run: string) => Promise<void> } = {
    label: robot.inactive ? 'verifyShortcutEnd' : 'verifyShortcutStop',
    ask: askAndVerifyStop,
  };
  return {
    requestChange,
    controlJob,
    startNew() {
      if (scopeLocked || start.yielding) return;
      if (plan.yieldStart) setConfirmation({ kind: 'drying', deviceId, program: plan.startProgram });
      else start.submit();
    },
    startLabel,
    yielding: start.yielding,
    displayedScope,
    canSelectScope,
    requestScopeChange,
    confirmation,
    confirmationAllowed: confirmation !== undefined && confirmationAllowed(confirmation),
    closeConfirmation: () => setConfirmation(undefined),
    confirmWork,
    verifyShortcutStop,
  };
}

export type Work = ReturnType<typeof useWork>;

// Start, also when it has to wait for the pad drying to stop.
function useStart(
  { draft, plan, robot, robotView, map, command }: Input,
  requestChange: (request: Command, interrupt?: boolean) => void,
) {
  const { visit, setNotice } = robotView;
  const [yielding, setYielding] = useState(false);
  function submit() {
    if (plan.needsPlanExecution) {
      const area = draft.selectedArea;
      if (plan.coordinatedCommand && robot.inactive && !plan.disabled)
        void command(plan.coordinatedCommand).then(receipt => {
          if (receipt?.status === 'submitted' && area) draft.releaseArea(area);
        });
      return;
    }
    if (plan.independent) {
      if (plan.directPassCommand && robot.inactive && !plan.disabled && plan.readyScope)
        requestChange(plan.directPassCommand, false);
      return;
    }
    const { scope, rooms, zones } = draft;
    const passes = draft.passes || undefined;
    if (scope === 'rooms') requestChange({ kind: 'rooms', rooms, mapId: map.id, revision: map.revision, passes });
    else if (scope === 'zone' && zones.length) requestChange(cleaningZoneCommand(zones, map.id, map.revision, passes));
    else if (scope === 'all') requestChange({ kind: 'start' });
  }
  // A start that waits for the pad drying to stop must see the newest render.
  const next = useRef({ plan, submit });
  next.current = { plan, submit };
  async function afterDrying(program: string) {
    const asked = visit();
    setYielding(true);
    setNotice('dryingStopping');
    try {
      const outcome = await yieldDrying({
        stop: async () => {
          const receipt = await command({ kind: 'stopDry' });
          if (receipt) setNotice('dryingStopping');
          return receipt;
        },
        drying: () => next.current.plan.drying,
        ready: () => visit() === asked && next.current.plan.startReady,
      });
      if (visit() !== asked) return;
      // The approval was for this cleaning; a selection that changed meanwhile is not started.
      if (outcome === 'ready' && next.current.plan.startProgram === program) next.current.submit();
      else setNotice(outcome === 'stopFailed' ? 'dryingNotStopped' : 'dryingStartCancelled');
    } finally {
      setYielding(false);
    }
  }
  return { yielding, submit, afterDrying };
}
