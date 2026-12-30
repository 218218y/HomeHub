// Driving the robot by hand: what the window may offer now, and every command it sends.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from './api';
import type { Receipt } from '../../../packages/api-contracts';
import type { Language, TextKey } from '../../../packages/i18n';
import { driveHold, type DriveState } from './drive/driveHold';
import { driveLink, type Direction, type DriveStatus } from './drive/driveLink';
import { useNavigation, type Destination } from './drive/useNavigation';
import { driveLabels } from './manual-drive-text';
import type { SpotRefusal } from './robot/spotAtRobot';

export type { Direction };
export const driveKeys: ReadonlyMap<string, Direction> = new Map([
  ['ArrowUp', 'forward'],
  ['ArrowLeft', 'left'],
  ['ArrowRight', 'right'],
  ['ArrowDown', 'reverse'],
]);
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

/** What the window says about a request that first waits for the robot to be at rest. */
export type TaskNotice =
  'settling' | 'locating' | 'settleFailed' | 'cleanRefused' | 'cleanAtDock' | 'dryingAsk' | 'dryingStop' | SpotRefusal;
// eslint-disable-next-line homehub/function-length -- Docking, leaving the dock and cleaning here share their states.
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
  const link = useMemo(() => driveLink(device, csrf, path), [device, csrf, path]);
  // An unreadable status cannot authorize a new drive or renew old intent. A drive to a point is still followed.
  const [engine, setEngine] = useState<Partial<DriveStatus>>();
  const available = engine?.available === true;
  const reverseAvailable = engine?.reverseAvailable === true;
  const leaveDockAvailable = engine?.leaveDockAvailable === true;
  const [open, setOpen] = useState(false);
  const [pressed, setPressed] = useState<Direction>();
  const [state, setState] = useState<DriveState>('ready');
  const [armReason, setArmReason] = useState<TextKey>();
  const steeringBlocked = coordinated && engine?.coordinatedSteering !== true;
  const [recovery, setRecovery] = useState<'' | 'checking' | 'recovered' | 'recoveryFailed'>('');
  const [confirmation, setConfirmation] = useState<null | boolean>(null);
  const pad = useRef<HTMLDivElement>(null);
  const launcher = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const messages = driveLabels[lang];
  const [leaveNotice, setLeaveNotice] = useState<
    'leaveSending' | 'leaveSent' | 'leaveRefused' | 'leaveUnknown' | 'leaveStayed'
  >();
  const [leaveReason, setLeaveReason] = useState<TextKey>();
  const leaveInProgress = useRef(false);
  const leaveAutoOpen = useRef(false);
  // Where the robot stands is a position from after `after`. After a drive by hand, one is enough; after
  // a drive to a point the robot is asked, because the last one can be from the way.
  const position = useRef({ after: 0, driven: false });
  const lastPositionAt = useRef(positionAt);
  lastPositionAt.current = positionAt;
  // From the first movement until the robot reports that it is idle again.
  const [driven, setDriven] = useState(false);
  useEffect(() => {
    if (robotActive) position.current.driven = false;
  }, [robotActive]);
  const [taskNotice, setTaskNotice] = useState<TaskNotice>();
  const [taskBusy, setTaskBusy] = useState(false);
  const task = useRef(0);
  // The arrow that sent the robot out of its dock or ended its way to a point, for as long as it is held.
  const waitingArrow = useRef<{ direction: Direction; input: string } | undefined>(undefined);
  const [dockBusy, setDockBusy] = useState(false);
  const dockInProgress = useRef(false);
  const dockSequence = useRef(0);
  const dockStopInProgress = useRef(false);
  const [dockNotice, setDockNotice] = useState<'dockSending' | 'dockAccepted' | 'dockUnknown'>();
  const [hold] = useState(() =>
    driveHold({
      state: setState,
      pressed: setPressed,
      moved: () => setDriven(true),
      stopped: () => (position.current = { after: lastPositionAt.current ?? 0, driven: true }),
      refused: error => {
        if (error instanceof ApiError && motionReasons.has(error.message)) setArmReason(error.message as TextKey);
      },
    }),
  );
  const { stop } = hold;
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
  const goToAvailable = engine?.goToAvailable === true;
  const navigation = useNavigation({
    link,
    targetMap,
    allowed: goToAvailable && canNavigate && online && !motionBusy && !taskBusy && !resting && controlsAtRest,
    watching: online,
    navigate,
    stopNavigation,
    canStop: canStopNavigation,
    over: () => pad.current?.focus({ preventScroll: true }),
  });
  const navBlocked = navigation.blocked;
  // An arrow, a cleaning and the way home first end a drive to a point.
  const canTakeOver = navBlocked && canStopNavigation && navigation.state !== 'navigationStopping';
  // Free for a request that ends the drive first, if there is one.
  const free = online && !motionBusy && (!navBlocked || canTakeOver) && !taskBusy && controlsAtRest;
  const dockAtOnce = canDock || resting || driven || navBlocked;
  const dockEnabled = free && (dockAtOnce || leaveTaskAndDock !== undefined);
  const canLeave = online && atDock && leaveDockAvailable;
  const leaveEnabled = free && !navBlocked && canLeave;
  const cleanEnabled = free && !navigation.picking && (!robotActive || drying || navBlocked);
  useEffect(() => {
    if (canDock && controlsAtRest && !resting) setDriven(false);
  }, [canDock, controlsAtRest, resting]);
  async function sendTarget() {
    if (!hold.free || dockInProgress.current) return;
    setDockNotice(undefined);
    position.current = { after: lastPositionAt.current ?? 0, driven: false };
    pad.current?.focus({ preventScroll: true });
    await navigation.send();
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
    if (notice) pad.current?.focus({ preventScroll: true });
    return !notice;
  }
  /** Ends the drive, by hand or to a point. Whether the robot confirmed that it stands. */
  async function standStill() {
    stop();
    if (!latest.current.canDock || hold.stopping || navigation.now.current !== 'ready') setTaskNotice('settling');
    if (hold.stopping && !(await hold.stopping)) return false;
    return navigation.now.current === 'ready' || navigation.stop();
  }
  /** Until the robot takes other work: after a drive by hand it stays in remote control for some seconds. */
  const released = (wanted: () => boolean) =>
    until(() => latest.current.online && latest.current.canDock, settleMs, wanted);
  async function settle(wanted: () => boolean) {
    return (await standStill()) && released(wanted);
  }
  /** Until the page knows where the standing robot is. Without an answer its last position still holds. */
  async function locate(wanted: () => boolean) {
    const { after, driven: byHand } = position.current;
    const reported = () => byHand && (lastPositionAt.current ?? 0) > after;
    if (reported()) return;
    const known = lastPositionAt.current;
    const asked = latest.current
      .refreshPosition(AbortSignal.timeout(15_000))
      .catch(() => undefined)
      .then(() => until(() => lastPositionAt.current !== known, 1000, wanted));
    await Promise.race([asked, until(reported, 16_000, wanted)]);
  }
  async function cleanHere() {
    if (!cleanEnabled) return;
    if (atDock || drying) {
      setTaskNotice('cleanAtDock');
      return;
    }
    const sent = await runTask(async wanted => {
      if (!(await standStill())) return 'settleFailed';
      // The robot stands, so its place is found while it still leaves remote control.
      const located = locate(wanted);
      if (!(await released(wanted))) return 'settleFailed';
      if (wanted()) setTaskNotice('locating');
      await located;
      return wanted() ? latest.current.cleanSpot(position.current.after) : undefined;
    });
    if (sent) setOpen(false);
  }
  async function sendDock() {
    if (!dockEnabled || dockInProgress.current || hold.uncertain) return;
    if (!dockAtOnce) return leaveTaskAndDock?.();
    if (!(await runTask(async wanted => ((await settle(wanted)) ? undefined : 'settleFailed')))) return;
    if (dockInProgress.current || !hold.free) return;
    dockInProgress.current = true;
    const sequence = ++dockSequence.current;
    setDockBusy(true);
    setDockNotice('dockSending');
    navigation.clear();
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
    if (!ready || leaveInProgress.current || dockInProgress.current || !hold.free || navigation.now.current !== 'ready')
      return;
    leaveInProgress.current = true;
    leaveAutoOpen.current = true;
    setDockNotice(undefined);
    setTaskNotice(undefined);
    navigation.clear();
    navigation.forgetOutcome();
    setLeaveNotice('leaveSending');
    setLeaveReason(undefined);
    try {
      const result = await link.leaveDock();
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
      void link.status(AbortSignal.timeout(3000)).then(
        value => {
          if (!value.stopUncertain) return;
          hold.doubt();
          setLeaveNotice('leaveUnknown');
        },
        () => {},
      );
    } finally {
      leaveInProgress.current = false;
    }
  }
  // A drive never outlives the account, the robot or the address that it was permitted for.
  useEffect(() => stop, [stop, link]);

  const { request: navigationRequest, now: navigationNow, follow: followNavigation, stopPicking } = navigation;
  useEffect(() => {
    const controller = new AbortController();
    let retry: number | undefined;
    const request = navigationRequest.current;
    const check = () =>
      void link.status(controller.signal).then(
        value => {
          if (controller.signal.aborted) return;
          setEngine(value);
          if (value.navigationPending && request === navigationRequest.current && navigationNow.current === 'ready') {
            stop();
            followNavigation(value.navigation === 'moving');
          }
          if (value.stopUncertain) hold.doubt();
          else if (!value.available || (hold.direction === 'reverse' && !value.reverseAvailable)) stop();
        },
        () => {
          if (controller.signal.aborted) return;
          setEngine(undefined);
          stopPicking();
          stop();
          if (online) retry = window.setTimeout(check, 3000);
        },
      );
    check();
    return () => {
      controller.abort();
      window.clearTimeout(retry);
    };
  }, [link, online, open, hold, stop, followNavigation, stopPicking, navigationRequest, navigationNow]);

  const letGo = useCallback(
    (input: string) => {
      if (waitingArrow.current?.input === input) waitingArrow.current = undefined;
      hold.letGo(input);
    },
    [hold],
  );
  useEffect(() => {
    // The release of an arrow is not seen from here on, so one that waits is forgotten too.
    const leave = () => {
      waitingArrow.current = undefined;
      stop();
    };
    const visibility = () => {
      if (document.hidden) leave();
    };
    const keyup = (event: KeyboardEvent) => letGo(event.key);
    window.addEventListener('blur', leave);
    window.addEventListener('pagehide', leave);
    window.addEventListener('keyup', keyup);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('blur', leave);
      window.removeEventListener('pagehide', leave);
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
      hold.uncertain ||
      confirmation !== null ||
      navigation.picking ||
      dockInProgress.current
    )
      return;
    if (navigation.now.current !== 'ready') {
      // The person takes over. The robot stops first; an arrow that is still held then drives on.
      if (!canStopNavigation) return;
      waitingArrow.current = { direction, input };
      cancelTask();
      if (navigation.now.current !== 'navigationStopping' && !(await navigation.stop()))
        waitingArrow.current = undefined;
      return;
    }
    // Forward is the way out of the dock. Held until the robot is out, it goes on driving.
    if (direction === 'forward' && leaveDockAvailable && (atDock || leaving)) {
      waitingArrow.current = { direction, input };
      if (atDock) void sendLeave();
      return;
    }
    if (motionBusy) return;
    cancelTask();
    setArmReason(undefined);
    setDockNotice(undefined);
    navigation.forgetOutcome();
    if (atDock || drying) {
      setTaskNotice(drying ? 'dryingAsk' : undefined);
      setState('blocked');
      return;
    }
    if (direction === 'reverse' && !reverseAvailable) {
      stop();
      return;
    }
    await hold.press(link, direction, input);
  }

  const latest = useRef({ online, canDock, canLeave, refreshPosition, cleanSpot, dock, start });
  latest.current = { online, canDock, canLeave, refreshPosition, cleanSpot, dock, start };
  // Out of the dock or stopped on its way, with the arrow still held: the drive goes on. A refused exit and
  // an unconfirmed stop forget the arrow.
  useEffect(() => {
    if (leaving || navBlocked) return;
    const arrow = waitingArrow.current;
    waitingArrow.current = undefined;
    if (arrow && !leaveNotice) void latest.current.start(arrow.direction, arrow.input);
  }, [leaving, leaveNotice, navBlocked]);

  async function verifyDock() {
    if (
      !online ||
      (state !== 'uncertain' && navigation.now.current !== 'navigationUnknown') ||
      recovery === 'checking' ||
      confirmation !== true
    )
      return;
    setConfirmation(null);
    setRecovery('checking');
    try {
      const result = await link.recover();
      if (result.state !== 'recovered') throw new Error('drive recovery unconfirmed');
      hold.recovered();
      navigation.recovered();
      setRecovery('recovered');
    } catch {
      setRecovery('recoveryFailed');
    }
  }
  const close = () => {
    stop();
    cancelTask();
    navigation.stopPicking();
    if (leaveNotice === 'leaveSent' || leaveNotice === 'leaveSending') leaveAutoOpen.current = false;
    if (navigation.now.current === 'navigationStopping') return;
    if (navigation.now.current !== 'ready' && canStopNavigation && !navigation.stopFailed.current) {
      void navigation.stop().then(stopped => {
        if (stopped) setOpen(false);
      });
      return;
    }
    setOpen(false);
  };
  const stopAll = () => {
    stop();
    cancelTask();
    waitingArrow.current = undefined;
    navigation.stopPicking();
    if (navigation.now.current !== 'ready') void navigation.stop();
    else {
      navigation.clear();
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
  const navigationStatus = navBlocked
    ? messages[navigation.state]
    : navigation.picking
      ? navigation.invalid
        ? messages.invalidTarget
        : messages.selectTarget
      : undefined;
  return {
    armReason,
    atDock,
    available,
    canStopNavigation,
    canTakeOver,
    close,
    confirmation,
    cleanEnabled,
    cleanHere,
    dockEnabled,
    dockNotice,
    goToAvailable,
    held: () => hold.held,
    launcher,
    leaveDockAvailable,
    leaveEnabled,
    leaveNotice,
    leaveReason,
    leaving,
    letGo,
    messages,
    motionBusy,
    /** Driven by hand now, or not yet standing after it. */
    moving: pressed !== undefined || state === 'arming' || state === 'holding' || state === 'stopping',
    navBlocked,
    navigation,
    navigationStatus,
    online,
    open,
    pad,
    pressed,
    recovery,
    reverseAvailable,
    sendDock,
    sendLeave,
    sendTarget,
    setConfirmation,
    setOpen,
    start,
    state,
    steeringBlocked,
    stop,
    stopAll,
    stopDryingAndLeave,
    t,
    taskNotice,
    verifyDock,
  };
}
export type Drive = ReturnType<typeof useManualDrive>;
