// Driving the robot by hand: what the window may offer now, and every command it sends.
import {
  decodeDriveStatus,
  decodeDriveLease,
  decodeDriveHold,
  decodeDriveStop,
  decodeDriveRecovery,
  decodeDriveArrival,
  decodeDriveLeaveDock,
} from '../../../packages/api-contracts/decode';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, prefix, read } from './api';
import { boundedJson } from '../../../../../shared/ui/react/device-client.ts';
import type { Point, Receipt } from '../../../packages/api-contracts';
import type { DriveTarget } from './MapView';
import type { Language, TextKey } from '../../../packages/i18n';
import { driveLabels } from './manual-drive-text';
import type { SpotRefusal } from './robot/spotAtRobot';

export type Direction = 'forward' | 'left' | 'right' | 'reverse';
export const driveKeys: ReadonlyMap<string, Direction> = new Map([
  ['ArrowUp', 'forward'],
  ['ArrowLeft', 'left'],
  ['ArrowRight', 'right'],
  ['ArrowDown', 'reverse'],
]);
export type DriveState =
  'ready' | 'arming' | 'holding' | 'resting' | 'stopping' | 'acknowledged' | 'uncertain' | 'blocked';

// Refusal reasons the service names for a leave-dock request; the page's own texts explain them.
const motionReasons: ReadonlySet<string> = new Set([
  'coordinationUnknown',
  'activeRunConflict',
  'admissionBusy',
  'mapHoldConflict',
  'mapRestorePending',
  'robotNotReady',
  'driveNotReady',
  'requestExpired',
]);
export type Hold = {
  direction: Direction;
  /** The key or the pointer that is down. None: released, and the robot rests in remote control. */
  input?: string;
  releasedAt: number;
  /** Counts the presses. One that the engine did not answer yet is still sent after its release. */
  press: number;
  sentPress: number;
  movingSince?: number;
  arm?: Promise<{ lease: string }>;
  lease?: string;
  sequence: number;
  timer?: number;
  restTimer?: number;
  wake?: () => void;
};
const heartbeatMs = 200;
// A press moves gently for this long, so a short touch is a small movement.
const gentleMs = 550;
// How long a released robot goes on cleaning where it stands.
const restMs = 20_000;
// A touch from longer ago is not carried out when the permission to drive finally arrives.
const touchMs = 3_000;
// After a drive the robot leaves remote control by itself, about ten seconds later.
const settleMs = 25_000;
// Off its charging contacts, the robot is clear of the dock this much later.
const clearOfDockMs = 6_000;

const pause = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms));
async function until(ready: () => boolean, limit: number, wanted: () => boolean) {
  for (const end = performance.now() + limit; wanted() && performance.now() < end; await pause(150))
    if (ready()) return true;
  return wanted() && ready();
}

export type Destination = { mapId: string; revision: string; point: Point };
/** What the window says about a request that first waits for the robot to be at rest. */
export type TaskNotice =
  'settling' | 'locating' | 'settleFailed' | 'cleanRefused' | 'cleanAtDock' | 'dryingAsk' | 'dryingStop' | SpotRefusal;
export type NavigationState =
  'ready' | 'navigationSending' | 'navigationAccepted' | 'navigationUnknown' | 'navigationStopping';
// eslint-disable-next-line homehub/function-length -- Holding, stopping and docking share their states. Dividing them waits for a check with the robot itself.
export function useManualDrive({
  device,
  csrf,
  path,
  online,
  lang,
  t,
  host,
  targetMap,
  canNavigate,
  canStopNavigation,
  navigate,
  stopNavigation,
  canDock,
  returningToDock,
  atDock,
  dock,
  leaveTaskAndDock,
  coordinated,
  robotActive,
  drying,
  stopDrying,
  positionAt,
  refreshPosition,
  cleanSpot,
}: {
  device: string;
  csrf: string;
  path: string;
  online: boolean;
  lang: Language;
  t: (key: TextKey) => string;
  host: HTMLElement | null;
  coordinated: boolean;
  targetMap?: { id: string; revision: string };
  canNavigate: boolean;
  canStopNavigation: boolean;
  navigate: (target: Destination) => Promise<Receipt | undefined>;
  stopNavigation: () => Promise<Receipt | undefined>;
  canDock: boolean;
  returningToDock: boolean;
  atDock: boolean;
  dock: () => Promise<Receipt | undefined>;
  /** Asks whether to give up the task of the robot and return. Only while there is a task to give up. */
  leaveTaskAndDock: (() => void) | undefined;
  /** The robot works on a task of its own. */
  robotActive: boolean;
  /** The station dries the mop pads and can stop. */
  drying: boolean;
  stopDrying: () => Promise<Receipt | undefined>;
  positionAt?: number;
  refreshPosition: (signal: AbortSignal) => Promise<unknown>;
  /** Cleans around the robot, which was not moved after `after`. */
  cleanSpot: (after: number) => Promise<SpotRefusal | 'cleanRefused' | undefined>;
}) {
  const [available, setAvailable] = useState(false);
  const [reverseAvailable, setReverseAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  const [pressed, setPressed] = useState<Direction>();
  const [state, setState] = useState<DriveState>('ready');
  const [armReason, setArmReason] = useState<TextKey>();
  const [coordinatedSteering, setCoordinatedSteering] = useState(false);
  const steeringBlocked = coordinated && !coordinatedSteering;
  const [recovery, setRecovery] = useState<'' | 'checking' | 'recovered' | 'recoveryFailed'>('');
  const [confirmation, setConfirmation] = useState<null | boolean>(null);
  const current = useRef<Hold | undefined>(undefined);
  const pendingStop = useRef<Promise<boolean> | undefined>(undefined);
  const pad = useRef<HTMLDivElement>(null);
  const launcher = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const unavailable = useRef(false);
  const messages = driveLabels[lang];
  const [goToAvailable, setGoToAvailable] = useState(false);
  const [picking, setPicking] = useState(false);
  const [leaveDockAvailable, setLeaveDockAvailable] = useState(false);
  const [leaveNotice, setLeaveNotice] = useState<
    'leaveSending' | 'leaveSent' | 'leaveRefused' | 'leaveUnknown' | 'leaveStayed'
  >();
  const [leaveReason, setLeaveReason] = useState<TextKey>();
  const leaveInProgress = useRef(false);
  const leaveAutoOpen = useRef(false);
  const [arrivalHandoff, setArrivalHandoff] = useState(false);
  const [arrivalCommand, setArrivalCommand] = useState<string>();
  const [arrived, setArrived] = useState(false);
  const positionAfter = useRef(0);
  const lastPositionAt = useRef(positionAt);
  lastPositionAt.current = positionAt;
  // From the first movement until the robot reports that it is idle again.
  const [driven, setDriven] = useState(false);
  const [taskNotice, setTaskNotice] = useState<TaskNotice>();
  const [taskBusy, setTaskBusy] = useState(false);
  const task = useRef(0);
  // The arrow that sent the robot out of its dock, for as long as it is held.
  const exitInput = useRef<string | undefined>(undefined);
  const [dockBusy, setDockBusy] = useState(false);
  const dockInProgress = useRef(false);
  const dockSequence = useRef(0);
  const dockStopInProgress = useRef(false);
  const [dockNotice, setDockNotice] = useState<'dockSending' | 'dockAccepted' | 'dockUnknown'>();
  const [destination, setDestination] = useState<Destination>();
  const [invalidTarget, setInvalidTarget] = useState(false);
  const [navigation, setNavigation] = useState<NavigationState>('ready');
  const navigationRef = useRef<NavigationState>('ready');
  const navSequence = useRef(0);
  const navigationStopFailed = useRef(false);
  const setNav = useCallback((next: NavigationState) => {
    navigationRef.current = next;
    setNavigation(next);
  }, []);
  const navBlocked = navigation !== 'ready';
  const selectedTarget =
    destination && targetMap?.id === destination.mapId && targetMap?.revision === destination.revision
      ? destination
      : undefined;
  // From the leave-dock command until the robot is off the dock and at rest, it moves by itself.
  const leaving = leaveNotice === 'leaveSending' || leaveNotice === 'leaveSent';
  const cancelTask = useCallback(() => {
    ++task.current;
    setTaskBusy(false);
    setTaskNotice(undefined);
  }, []);
  const motionBusy =
    dockBusy ||
    leaving ||
    returningToDock ||
    (!atDock && (dockNotice === 'dockAccepted' || dockNotice === 'dockUnknown'));
  useEffect(() => {
    if (atDock && !dockBusy) setDockNotice(undefined);
  }, [atDock, dockBusy]);
  // Off the dock, and idle or clear of it: the exit is over. Still docked a minute later: it did not leave.
  useEffect(() => {
    if (leaveNotice !== 'leaveSent' || atDock || !online) return;
    const over = () => {
      setLeaveNotice(undefined);
      if (!leaveAutoOpen.current || !host || document.hidden || !document.hasFocus()) return;
      setOpen(true);
      pad.current?.focus({ preventScroll: true });
    };
    if (canDock) return over();
    const timer = window.setTimeout(over, clearOfDockMs);
    return () => window.clearTimeout(timer);
  }, [leaveNotice, atDock, canDock, online, host]);
  useEffect(() => {
    if (leaveNotice !== 'leaveSent') return;
    const timer = window.setTimeout(() => setLeaveNotice(atDock ? 'leaveStayed' : undefined), 60_000);
    return () => window.clearTimeout(timer);
  }, [leaveNotice, atDock]);
  const resting = state === 'resting';
  const controlsAtRest =
    !pressed && state !== 'stopping' && state !== 'uncertain' && state !== 'arming' && state !== 'holding';
  // Free for a request that ends the drive first, if there is one.
  const free = online && !motionBusy && !navBlocked && !taskBusy && controlsAtRest;
  const dockAtOnce = canDock || resting || driven;
  const dockEnabled = free && (dockAtOnce || leaveTaskAndDock !== undefined);
  const canLeave = online && atDock && leaveDockAvailable;
  const leaveEnabled = free && canLeave;
  const cleanEnabled = free && !picking && (!robotActive || drying);
  useEffect(() => {
    if (canDock && controlsAtRest && !resting) setDriven(false);
  }, [canDock, controlsAtRest, resting]);
  const canPick =
    !motionBusy &&
    goToAvailable &&
    online &&
    canNavigate &&
    Boolean(targetMap) &&
    !navBlocked &&
    !taskBusy &&
    !resting &&
    controlsAtRest;
  useEffect(() => {
    setPicking(false);
    setDestination(undefined);
    setInvalidTarget(false);
  }, [targetMap?.id, targetMap?.revision]);
  useEffect(() => {
    if (!canPick) setPicking(false);
  }, [canPick]);

  useEffect(() => {
    if (!open || !online || !arrivalHandoff || !arrivalCommand || navigation !== 'navigationAccepted') return;
    const controller = new AbortController();
    const sequence = navSequence.current;
    let next: number;
    const deadline = performance.now() + 120_000;
    const check = async () => {
      if (controller.signal.aborted || sequence !== navSequence.current) return;
      if (performance.now() >= deadline) {
        setNav('navigationUnknown');
        return;
      }
      if (!document.hidden) {
        try {
          const result = await read(
            path,
            decodeDriveArrival,
            'POST',
            { action: 'completeNavigation', device, command: arrivalCommand },
            csrf,
            controller.signal,
          );
          if (controller.signal.aborted || sequence !== navSequence.current) return;
          if (result.state === 'arrived') {
            ++navSequence.current;
            setNav('ready');
            setArrivalCommand(undefined);
            setDestination(undefined);
            setInvalidTarget(false);
            setArrived(true);
            pad.current?.focus({ preventScroll: true });
            return;
          }
        } catch {
          /* The manual Stop and the interlock remain available. */
        }
      }
      if (!controller.signal.aborted) next = window.setTimeout(() => void check(), 1500);
    };
    void check();
    return () => {
      controller.abort();
      window.clearTimeout(next);
    };
  }, [open, online, arrivalHandoff, arrivalCommand, navigation, path, device, csrf, setNav]);

  async function sendTarget() {
    if (
      !canPick ||
      !selectedTarget ||
      !picking ||
      current.current ||
      pendingStop.current ||
      unavailable.current ||
      navigationRef.current !== 'ready'
    )
      return;
    if (dockInProgress.current) return;
    setDockNotice(undefined);
    const sequence = ++navSequence.current;
    navigationStopFailed.current = false;
    setArrived(false);
    setArrivalCommand(undefined);
    setNav('navigationSending');
    setPicking(false);
    const receipt = await navigate(selectedTarget).catch(() => undefined);
    if (sequence === navSequence.current) {
      const accepted = receipt?.status === 'accepted' || receipt?.status === 'verified';
      if (accepted) setArrivalCommand(receipt.id);
      setNav(accepted ? 'navigationAccepted' : 'navigationUnknown');
    }
  }
  /** Runs one request of the window. `body` asks `wanted` whether it was cancelled meanwhile. */
  async function runTask(body: (wanted: () => boolean) => Promise<TaskNotice | undefined>) {
    const id = ++task.current;
    const wanted = () => task.current === id;
    setTaskBusy(true);
    const notice = await body(wanted);
    if (!wanted()) return false;
    setTaskBusy(false);
    setTaskNotice(notice);
    return !notice;
  }
  /** Ends the drive and waits until the robot takes other work. */
  async function settle(wanted: () => boolean) {
    stop();
    if (!latest.current.canDock || pendingStop.current) setTaskNotice('settling');
    if (pendingStop.current && !(await pendingStop.current)) return false;
    return until(() => latest.current.online && latest.current.canDock, settleMs, wanted);
  }
  async function cleanHere() {
    if (!cleanEnabled) return;
    if (atDock || drying) {
      setTaskNotice('cleanAtDock');
      return;
    }
    const sent = await runTask(async wanted => {
      if (!(await settle(wanted))) return 'settleFailed';
      setTaskNotice('locating');
      // Without an answer the last position still holds, when it is from after the drive.
      const known = lastPositionAt.current;
      await latest.current.refreshPosition(AbortSignal.timeout(15_000)).catch(() => undefined);
      await until(() => lastPositionAt.current !== known, 3000, wanted);
      return wanted() ? latest.current.cleanSpot(positionAfter.current) : undefined;
    });
    if (sent) setOpen(false);
  }
  async function sendDock() {
    if (!dockEnabled || dockInProgress.current || unavailable.current || navigationRef.current !== 'ready') return;
    if (!dockAtOnce) return leaveTaskAndDock?.();
    if (!(await runTask(async wanted => ((await settle(wanted)) ? undefined : 'settleFailed')))) return;
    if (dockInProgress.current || current.current) return;
    dockInProgress.current = true;
    const sequence = ++dockSequence.current;
    setDockBusy(true);
    setDockNotice('dockSending');
    setPicking(false);
    setDestination(undefined);
    setInvalidTarget(false);
    try {
      const receipt = await latest.current.dock().catch(() => undefined);
      if (sequence === dockSequence.current)
        setDockNotice(
          receipt?.status === 'accepted' || receipt?.status === 'verified' ? 'dockAccepted' : 'dockUnknown',
        );
    } finally {
      dockInProgress.current = false;
      setDockBusy(false);
    }
  }
  /** The station finishes its work first; then the robot can leave it. */
  async function stopDryingAndLeave() {
    if (!drying || taskBusy) return;
    const ready = await runTask(async wanted => {
      setTaskNotice('dryingStop');
      await stopDrying().catch(() => undefined);
      return (await until(() => latest.current.canLeave, settleMs, wanted)) ? undefined : 'settleFailed';
    });
    if (ready) await sendLeave(ready);
  }
  async function sendLeave(ready = leaveEnabled) {
    if (
      !ready ||
      leaveInProgress.current ||
      dockInProgress.current ||
      current.current ||
      pendingStop.current ||
      unavailable.current ||
      navigationRef.current !== 'ready'
    )
      return;
    leaveInProgress.current = true;
    leaveAutoOpen.current = true;
    setDockNotice(undefined);
    setTaskNotice(undefined);
    setPicking(false);
    setDestination(undefined);
    setInvalidTarget(false);
    setArrived(false);
    setLeaveNotice('leaveSending');
    setLeaveReason(undefined);
    try {
      const result = await read(
        path,
        decodeDriveLeaveDock,
        'POST',
        { action: 'leaveDock', device },
        csrf,
        AbortSignal.timeout(12_000),
      );
      if (result.state === 'leaveDockAcknowledged') {
        setLeaveNotice('leaveSent');
        return;
      }
      throw new Error('leave-dock not confirmed');
    } catch (error) {
      // The service keeps its stop interlock whenever it could not confirm the stop, so ask it.
      setLeaveNotice(error instanceof ApiError ? 'leaveRefused' : 'leaveUnknown');
      // The service names why it refused when the cause is known (coordination, a held zone, readiness).
      if (error instanceof ApiError && motionReasons.has(error.message)) setLeaveReason(error.message as TextKey);
      void read(path, decodeDriveStatus, 'GET', undefined, undefined, AbortSignal.timeout(3000)).then(
        value => {
          if (value.stopUncertain) {
            unavailable.current = true;
            stop();
            setState('uncertain');
            setLeaveNotice('leaveUnknown');
          }
        },
        () => {},
      );
    } finally {
      leaveInProgress.current = false;
    }
  }
  async function stopTarget(closeAfter = false) {
    if (!canStopNavigation || navigationRef.current === 'ready' || navigationRef.current === 'navigationStopping')
      return;
    const sequence = ++navSequence.current;
    navigationStopFailed.current = false;
    setArrivalCommand(undefined);
    setNav('navigationStopping');
    const receipt = await stopNavigation().catch(() => undefined);
    if (sequence !== navSequence.current) return;
    if (receipt?.status === 'verified') {
      setNav('ready');
      setDestination(undefined);
      setInvalidTarget(false);
      if (closeAfter) setOpen(false);
    } else {
      navigationStopFailed.current = true;
      setNav('navigationUnknown');
    }
  }

  const release = useCallback(
    async (lease: string) => {
      const response = await fetch(prefix + path, {
        method: 'POST',
        keepalive: true,
        cache: 'no-store',
        signal: AbortSignal.timeout(6500),
        headers: { 'Content-Type': 'application/json', 'X-Dreame-CSRF': csrf },
        body: JSON.stringify({ action: 'stop', lease }),
      });
      if (!response.ok) throw new Error('drive stop unconfirmed');
      return decodeDriveStop(await boundedJson(response, 64 * 1024)).state;
    },
    [csrf, path],
  );

  // One arm/stop transaction at a time, including a release during an in-flight arm.
  // A new held input may wait for the previous transaction, but cannot bypass it.
  const stop = useCallback(() => {
    const hold = current.current;
    if (!hold) return;
    current.current = undefined;
    setPressed(undefined);
    window.clearTimeout(hold.timer);
    window.clearTimeout(hold.restTimer);
    if (!hold.arm) {
      if (!pendingStop.current) setState('ready');
      return;
    }
    setState('stopping');
    const completion = (async () => {
      let lease: string;
      try {
        lease = hold.lease ?? (await hold.arm!).lease;
      } catch {
        return 'noMovement';
      } // No hold was issued without a lease.
      try {
        return await release(lease);
      } catch {
        return 'uncertain';
      }
    })().then(result => {
      const next = unavailable.current
        ? 'uncertain'
        : result === 'stopAcknowledged'
          ? 'acknowledged'
          : result === 'noMovement'
            ? 'ready'
            : 'uncertain';
      if (next === 'uncertain') unavailable.current = true;
      if (next === 'acknowledged') positionAfter.current = lastPositionAt.current ?? 0;
      setState(next);
      pendingStop.current = undefined;
      return next !== 'uncertain';
    });
    pendingStop.current = completion;
  }, [release]);

  // Letting go ends the movement and not the drive: the robot goes on cleaning where it stands.
  const letGo = useCallback(
    (input: string) => {
      if (exitInput.current === input) exitInput.current = undefined;
      const hold = current.current;
      if (hold?.input !== input) return;
      hold.input = undefined;
      hold.releasedAt = performance.now();
      setPressed(undefined);
      hold.restTimer = window.setTimeout(stop, restMs);
      hold.wake?.();
    },
    [stop],
  );

  useEffect(() => {
    const controller = new AbortController();
    let retry: number | undefined;
    const sequence = navSequence.current;
    const check = () =>
      void read(path, decodeDriveStatus, 'GET', undefined, undefined, controller.signal).then(
        value => {
          if (controller.signal.aborted) return;
          setAvailable(value.available === true);
          setCoordinatedSteering(value.coordinatedSteering === true);
          setReverseAvailable(value.reverseAvailable === true);
          setGoToAvailable(value.goToAvailable === true);
          setLeaveDockAvailable(value.leaveDockAvailable === true);
          setArrivalHandoff(value.arrivalHandoff === true);
          if (value.navigationPending && sequence === navSequence.current && navigationRef.current === 'ready') {
            stop();
            setNav('navigationUnknown');
          }
          if (value.stopUncertain) {
            unavailable.current = true;
            stop();
            setState('uncertain');
          } else if (!value.available || (current.current?.direction === 'reverse' && !value.reverseAvailable)) stop();
        },
        () => {
          if (controller.signal.aborted) return;
          // An unreadable status cannot authorize a new drive or renew old intent.
          setAvailable(false);
          setCoordinatedSteering(false);
          setReverseAvailable(false);
          setGoToAvailable(false);
          setLeaveDockAvailable(false);
          setPicking(false);
          stop();
          if (online) retry = window.setTimeout(check, 3000);
        },
      );
    check();
    return () => {
      controller.abort();
      window.clearTimeout(retry);
    };
  }, [device, online, open, path, stop, setNav]);

  useEffect(() => {
    const visibility = () => {
      if (document.hidden) stop();
    };
    const keyup = (event: KeyboardEvent) => letGo(event.key);
    window.addEventListener('blur', stop);
    window.addEventListener('pagehide', stop);
    window.addEventListener('keyup', keyup);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('blur', stop);
      window.removeEventListener('pagehide', stop);
      window.removeEventListener('keyup', keyup);
      document.removeEventListener('visibilitychange', visibility);
      stop();
    };
  }, [stop, letGo]);
  useEffect(() => {
    if (!online || steeringBlocked) stop();
  }, [online, steeringBlocked, stop]);
  // Modal owns initial pad focus on every mount, including StrictMode replay.
  // This effect only restores the launcher when manual drive is closed.
  useEffect(() => {
    if (!open && wasOpen.current) launcher.current?.focus({ preventScroll: true });
    wasOpen.current = open;
  }, [open]);
  useEffect(() => {
    if (!host) {
      stop();
      cancelTask();
      setOpen(false);
      setConfirmation(null);
    }
  }, [host, stop, cancelTask]);

  async function start(direction: Direction, input: string) {
    if (
      steeringBlocked ||
      !online ||
      !available ||
      !open ||
      unavailable.current ||
      confirmation !== null ||
      picking ||
      navigationRef.current !== 'ready' ||
      dockInProgress.current
    )
      return;
    // Forward is the way out of the dock. Held until the robot is out, it goes on driving.
    if (direction === 'forward' && leaveDockAvailable && (atDock || leaving)) {
      exitInput.current = input;
      if (atDock) void sendLeave();
      return;
    }
    if (motionBusy) return;
    cancelTask();
    setArmReason(undefined);
    setDockNotice(undefined);
    if (atDock || drying) {
      setTaskNotice(drying ? 'dryingAsk' : undefined);
      setState('blocked');
      return;
    }
    if (direction === 'reverse' && !reverseAvailable) {
      stop();
      return;
    }
    const active = current.current;
    if (active) {
      // The newest held direction owns the lease. Releasing an older key does
      // not stop the newer direction; releasing the owner always stops.
      if (active.input === input && active.direction === direction) return;
      active.input = input;
      active.direction = direction;
      active.movingSince = undefined;
      ++active.press;
      window.clearTimeout(active.restTimer);
      setPressed(direction);
      active.wake?.();
      return;
    }
    const hold: Hold = { direction, input, releasedAt: 0, press: 1, sentPress: 0, sequence: 0 };
    current.current = hold;
    setPressed(direction);
    if (pendingStop.current) {
      const stopped = await pendingStop.current;
      if (current.current !== hold) return;
      if (!stopped || unavailable.current) {
        current.current = undefined;
        setPressed(undefined);
        return;
      }
    }
    setState('arming');
    try {
      hold.arm = read(path, decodeDriveLease, 'POST', { action: 'arm', device }, csrf, AbortSignal.timeout(11_000));
      const { lease } = await hold.arm;
      if (current.current !== hold) return; // stop() owns cleanup of this arm.
      hold.lease = lease;
      if (hold.input === undefined && performance.now() - hold.releasedAt > touchMs) {
        stop();
        return;
      }
      let inFlight = false;
      const renew = async () => {
        if (current.current !== hold || inFlight) return;
        window.clearTimeout(hold.timer);
        inFlight = true;
        const started = performance.now();
        const { press } = hold;
        const moving = () => hold.input !== undefined || hold.sentPress < hold.press;
        const move = moving();
        if (move) hold.movingSince ??= started;
        const sequence = ++hold.sequence;
        const pace = started - (hold.movingSince ?? started) < gentleMs ? 'gentle' : 'full';
        try {
          const result = await read(
            path,
            decodeDriveHold,
            'POST',
            move
              ? { action: 'hold', lease, direction: hold.direction, sequence, pace }
              : { action: 'rest', lease, sequence },
            csrf,
            AbortSignal.timeout(500),
          );
          if (result.accepted !== true) throw new Error('hold not accepted');
          if (current.current !== hold) return;
          if (move) {
            hold.sentPress = press;
            setDriven(true);
          }
          setState(moving() ? 'holding' : 'resting');
        } catch {
          if (current.current === hold) stop();
        } finally {
          inFlight = false;
        }
        if (current.current !== hold) return;
        // Send a changed intent immediately after the outstanding request. Do
        // not queue old directions or let two requests race at the server.
        const changed = press !== hold.press || move !== moving();
        const delay = changed ? 0 : Math.max(0, heartbeatMs - (performance.now() - started));
        hold.timer = window.setTimeout(() => void renew(), delay);
      };
      hold.wake = () => {
        if (!inFlight) void renew();
      };
      void renew();
    } catch (error) {
      if (current.current === hold) {
        current.current = undefined;
        setPressed(undefined);
        setState(unavailable.current ? 'uncertain' : 'blocked');
        if (error instanceof ApiError && motionReasons.has(error.message)) setArmReason(error.message as TextKey);
        void read(path, decodeDriveStatus, 'GET', undefined, undefined, AbortSignal.timeout(1500)).then(
          value => {
            if (value.stopUncertain) {
              unavailable.current = true;
              stop();
              setState('uncertain');
            }
          },
          () => {},
        );
      }
    }
  }

  const latest = useRef({ online, canDock, canLeave, refreshPosition, cleanSpot, dock, start });
  latest.current = { online, canDock, canLeave, refreshPosition, cleanSpot, dock, start };
  // Out of the dock with the arrow still held: the drive goes on. A refused exit forgets the arrow.
  useEffect(() => {
    if (leaving) return;
    const input = exitInput.current;
    exitInput.current = undefined;
    if (input !== undefined && !leaveNotice) void latest.current.start('forward', input);
  }, [leaving, leaveNotice]);

  async function verifyDock() {
    if (
      !online ||
      (state !== 'uncertain' && navigationRef.current !== 'navigationUnknown') ||
      recovery === 'checking' ||
      confirmation !== true
    )
      return;
    setConfirmation(null);
    setRecovery('checking');
    try {
      const result = await read(
        path,
        decodeDriveRecovery,
        'POST',
        { action: 'recover', device, dockedAndStopped: true },
        csrf,
        AbortSignal.timeout(6000),
      );
      if (result.state !== 'recovered') throw new Error('drive recovery unconfirmed');
      unavailable.current = false;
      setState('ready');
      ++navSequence.current;
      navigationStopFailed.current = false;
      setNav('ready');
      setDestination(undefined);
      setRecovery('recovered');
    } catch {
      setRecovery('recoveryFailed');
    }
  }
  const close = () => {
    stop();
    cancelTask();
    setPicking(false);
    if (leaveNotice === 'leaveSent' || leaveNotice === 'leaveSending') leaveAutoOpen.current = false;
    if (navigationRef.current === 'navigationStopping') return;
    if (navigationRef.current !== 'ready' && canStopNavigation && !navigationStopFailed.current) {
      void stopTarget(true);
      return;
    }
    setOpen(false);
  };
  const stopAll = () => {
    stop();
    cancelTask();
    exitInput.current = undefined;
    setPicking(false);
    if (navigationRef.current !== 'ready') void stopTarget();
    else {
      setDestination(undefined);
      if (
        canStopNavigation &&
        !dockStopInProgress.current &&
        (dockInProgress.current || returningToDock || dockNotice === 'dockAccepted' || dockNotice === 'dockUnknown')
      ) {
        dockStopInProgress.current = true;
        const sequence = ++dockSequence.current;
        void stopNavigation()
          .then(
            receipt => {
              if (sequence === dockSequence.current)
                setDockNotice(receipt?.status === 'verified' ? undefined : 'dockUnknown');
            },
            () => {
              if (sequence === dockSequence.current) setDockNotice('dockUnknown');
            },
          )
          .finally(() => {
            dockStopInProgress.current = false;
          });
      }
    }
  };
  const targetSelection: DriveTarget = {
    selecting: picking && canPick,
    point: selectedTarget?.point,
    onPick: point => {
      if (!canPick || !picking || !targetMap) return;
      setInvalidTarget(!point);
      setDestination(point ? { mapId: targetMap.id, revision: targetMap.revision, point } : undefined);
    },
  };
  const navigationStatus = navBlocked
    ? messages[navigation === 'navigationAccepted' && !arrivalHandoff ? 'legacyArrival' : navigation]
    : picking
      ? invalidTarget
        ? messages.invalidTarget
        : messages.selectTarget
      : undefined;
  return {
    armReason,
    arrived,
    atDock,
    available,
    canPick,
    canStopNavigation,
    close,
    confirmation,
    current,
    cleanEnabled,
    cleanHere,
    dockEnabled,
    dockNotice,
    goToAvailable,
    launcher,
    leaveDockAvailable,
    leaveEnabled,
    leaveNotice,
    leaveReason,
    leaving,
    letGo,
    messages,
    motionBusy,
    navBlocked,
    navigation,
    navigationStatus,
    online,
    open,
    pad,
    picking,
    pressed,
    recovery,
    reverseAvailable,
    selectedTarget,
    sendDock,
    sendLeave,
    sendTarget,
    setConfirmation,
    setDestination,
    setInvalidTarget,
    setOpen,
    setPicking,
    start,
    state,
    steeringBlocked,
    stop,
    stopAll,
    stopDryingAndLeave,
    t,
    taskNotice,
    targetSelection,
    verifyDock,
  };
}
export type Drive = ReturnType<typeof useManualDrive>;
