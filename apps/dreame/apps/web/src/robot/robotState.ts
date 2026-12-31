import type { Snapshot } from '../../../../packages/api-contracts/index.ts';

/** What the robot and a shared run report now. Reads the snapshot only; nothing here is a choice of this page. */
export function robotState(snapshot: Snapshot, demo: boolean, clock: number) {
  const phase = snapshot.phase;
  const active = snapshot.workActive ?? ['cleaning', 'paused', 'returning', 'stationBusy'].includes(phase);
  const canCancel = snapshot.canCancel ?? active;
  const cleaningJob = snapshot.cleaningJob ?? (phase === 'cleaning' || phase === 'paused');
  const geniusActive = Boolean(snapshot.cleanGenius && snapshot.cleanGenius.level !== 'off');
  return {
    phase,
    active,
    canCancel,
    inactive: !active && (phase === 'docked' || phase === 'idle'),
    cleaningJob,
    // The running job is read-only observation, never a draft to be submitted.
    // Keep the next-job selection independent, including when external updates arrive.
    scopeLocked: !demo && cleaningJob,
    /** The robot rests in the station, and goes on with the next stage of the program by itself. */
    betweenStages: !demo && !cleaningJob && snapshot.cleaningTask?.stageDone === true,
    geniusActive,
    separatePassesAvailable: snapshot.mode === 'sweepThenMop' && !geniusActive,
    ...sharedRunState(snapshot, demo, clock),
  };
}

function sharedRunState(snapshot: Snapshot, demo: boolean, clock: number) {
  const reported =
    snapshot.jobControl ??
    (snapshot.phase === 'cleaning' ? 'pause' : snapshot.phase === 'paused' ? 'resume' : undefined);
  const sharedRun = !demo && snapshot.coordinationArmed === true ? snapshot.sharedRun : undefined;
  const mapHold = sharedRun?.mapHold;
  const coordinationFresh =
    snapshot.coordinationUnknown !== true &&
    snapshot.coordinationUpdatedAt !== undefined &&
    Math.abs(clock - snapshot.coordinationUpdatedAt) < 16_000;
  const heldNative = coordinationFresh && mapHold === 'held' && sharedRun?.nativeHoldControl === true;
  const exclusionBusy = !demo && !heldNative && (snapshot.exclusionBusy === true || Boolean(sharedRun));
  const durableControl = !mapHold && sharedRun?.durableControl === true && sharedRun.state !== 'cancel_review';
  const intent = sharedRun?.controlIntent;
  const pendingControl =
    intent && (intent.status === 'pending' || intent.status === 'applying' || intent.status === 'unknown')
      ? intent
      : undefined;
  const jobAction: 'pause' | 'resume' | undefined = (mapHold ? !heldNative : sharedRun?.state === 'cancel_review')
    ? undefined
    : durableControl && pendingControl
      ? pendingControl.action === 'pause'
        ? 'resume'
        : 'pause'
      : (reported ??
        ((durableControl || sharedRun?.state === 'ready') && sharedRun
          ? sharedRun.controlPaused
            ? 'resume'
            : 'pause'
          : undefined));
  return {
    sharedRun,
    mapHold,
    coordinationFresh,
    heldNative,
    /** The hold of a person's own area. A late report closes saving through `exclusionBusy`, not this. */
    manualHold:
      !demo && mapHold === 'held' && sharedRun?.nativeHoldControl === true && !sharedRun.forShortcut
        ? sharedRun.id
        : !demo && !sharedRun && snapshot.localMapHeld === true
          ? 'local'
          : undefined,
    heldNativeStop: sharedRun?.nativeHoldControl === true && sharedRun.mapHeld === true,
    exclusionBusy,
    durableControl,
    pendingControl,
    // A pause or a resume is accepted although the run holds the robot.
    busyRunPausable:
      exclusionBusy &&
      sharedRun?.state !== 'cancel_review' &&
      (durableControl ||
        snapshot.exclusionCanPause === true ||
        snapshot.localNativeActive === true ||
        sharedRun?.state === 'ready' ||
        (sharedRun?.state === 'dispatching' && Boolean(reported))),
    jobAction,
  };
}

export type RobotState = ReturnType<typeof robotState>;

/** What this page may do now, from the account, the connection and the service. */
export function robotAccess(input: {
  snapshot: Snapshot;
  demo: boolean;
  viewOnly: boolean;
  authBusy: boolean;
  available: boolean;
  streamLost: boolean;
  csrf: string;
  sharedRun: RobotState['sharedRun'];
}) {
  const { snapshot, demo, authBusy, available, csrf } = input;
  const readOnlyAccount = !demo && input.viewOnly;
  const liveData = !authBusy && (demo || (available && !input.streamLost)) && snapshot.connection === 'online';
  return {
    readOnlyAccount,
    liveData,
    canControl: !readOnlyAccount && liveData,
    canStop:
      !readOnlyAccount &&
      !authBusy &&
      (demo || (available && Boolean(csrf && snapshot.device?.id))) &&
      (Boolean(input.sharedRun) || snapshot.connection === 'online' || snapshot.connection === 'stale'),
  };
}

export type RobotAccess = ReturnType<typeof robotAccess>;

export function robotFaults(snapshot: Snapshot) {
  const telemetry =
    snapshot.faults ?? (snapshot.warning ? [{ code: snapshot.warning, meaning: snapshot.warning }] : []);
  return snapshot.attention === undefined
    ? telemetry
    : telemetry.filter(fault => snapshot.phase !== 'error' && [68, 114].includes(fault.meaning));
}
