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
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowUp, Gamepad2, House, LogOut, MapPin, RotateCcw, RotateCw, Square } from 'lucide-react';
import { ApiError, prefix, read } from './api';
import { boundedJson } from '../../../../../shared/ui/react/device-client.ts';
import { Modal } from './Modal';
import type { Point, Receipt } from '../../../packages/api-contracts';
import type { DriveTarget } from './MapView';
import type { Language, TextKey } from '../../../packages/i18n';

const directions = [
  ['forward', ArrowUp],
  ['left', RotateCcw],
  ['right', RotateCw],
  ['reverse', ArrowDown],
] as const;
type Direction = (typeof directions)[number][0];
const keys: ReadonlyMap<string, Direction> = new Map([
  ['ArrowUp', 'forward'],
  ['ArrowLeft', 'left'],
  ['ArrowRight', 'right'],
  ['ArrowDown', 'reverse'],
]);
type DriveState = 'ready' | 'arming' | 'holding' | 'stopping' | 'acknowledged' | 'uncertain' | 'blocked';

const labels = {
  he: {
    title: 'נהיגה ידנית',
    close: 'סגור',
    forward: 'קדימה',
    left: 'סובב שמאלה',
    right: 'סובב ימינה',
    reverse: 'נסיעה לאחור',
    stop: 'עצור',
    instructions: 'בהשגחה בלבד · החזיקו לתנועה, שחררו לעצירה (עד 30 שניות).',
    target: 'שליחה לנקודה',
    targetDisabled: 'ניווט לנקודה טרם אומת בדגם זה',
    selectTarget: 'בחרו נקודה פנויה במפה',
    invalidTarget: 'בחרו נקודה בתוך חדר, מחוץ לאזור אסור',
    sendTarget: 'שלח לנקודה',
    navigationSending: 'שולח יעד…',
    navigationAccepted: 'הפקודה התקבלה. ממתין לאימות הגעה. אפשר לעצור בכל רגע.',
    navigationUnknown: 'מצב הניווט אינו ודאי. בדקו את השואב ולחצו עצור.',
    navigationStopping: 'מאמת עצירת ניווט…',
    depart: 'יציאה מהתחנה',
    departHint: 'יציאה מהתחנה: השואב יוצא ועוצר מולה',
    leaveSending: 'שולח פקודת יציאה מהתחנה…',
    leaveSent: 'השואב יוצא מהתחנה ויעצור מולה. הוא עשוי להשמיע הודעת שליטה מרחוק ולהפעיל שאיבה.',
    leaveRefused: 'פקודת היציאה נדחתה. בדקו את מצב השואב ונסו שוב.',
    leaveUnknown: 'לא התקבל אישור ליציאה מהתחנה; בדקו את מצב השואב.',
    leaveStayed: 'השואב לא עזב את התחנה. בדקו אותו ונסו שוב.',
    arrived: 'השואב הגיע ליעד.',
    steeringBlocked: 'נהיגה עם החצים חסומה כשהשואב מנוהל בתיאום בין מחשבים.',
    legacyArrival: 'הפקודה התקבלה. לאחר ההגעה לחצו עצור כדי לחזור לנהיגה.',
    dock: 'חזרה לעמדת הטעינה',
    dockSending: 'שולח פקודת חזרה לעמדה…',
    dockAccepted: 'פקודת החזרה לעמדה התקבלה.',
    dockUnknown: 'החזרה לעמדה לא אומתה; בדקו את מצב השואב.',
    dockStopFirst: 'יש לעצור את הניווט לפני החזרה לעמדה.',
    reverseUnavailable: 'נסיעה לאחור טרם אומתה בדגם זה ולכן חסומה.',
    ready: 'מוכן',
    arming: 'בודק זמינות…',
    holding: 'שולח כיוון…',
    stopping: 'ממתין לאישור עצירה…',
    acknowledged: 'התקבל אישור לפקודת העצירה.',
    uncertain: 'העצירה לא אומתה. בדקו את השואב. נהיגה ופקודות תנועה חסומות כל עוד העצירה אינה ודאית.',
    blocked: 'לא ניתן להתחיל. השואב צריך להיות פנוי ומחוץ לעמדה.',
    recover: 'בדוק את השואב בעמדה',
    checking: 'בודק את מצב השואב…',
    recovered: 'השואב אומת בעמדה והחסימה שוחררה.',
    recoveryFailed: 'לא התקבל אימות שהשואב במנוחה ובעמדה. החסימה נשמרה.',
    recoveryTitle: 'אימות בטיחות בעמדת הטעינה',
    recoverySteps: [
      'ודאו ליד השואב שהוא עצר לחלוטין.',
      'כבו והפעילו את השואב מחדש.',
      'הניחו את השואב ידנית בעמדת הטעינה והמתינו לסיום פעולות העמדה.',
    ],
    confirmDock: 'אני ליד השואב והשלמתי את כל השלבים',
    confirmCheck: 'אמת מצב',
    cancel: 'ביטול',
    readOnly: 'המערכת תקרא את מצב השואב והעמדה.',
  },
  en: {
    title: 'Manual drive',
    close: 'Close',
    forward: 'Forward',
    left: 'Turn left',
    right: 'Turn right',
    reverse: 'Reverse',
    stop: 'Stop',
    instructions: 'Supervise · hold to move, release to stop (max 30 seconds).',
    target: 'Go to point',
    targetDisabled: 'Point navigation is not verified on this model',
    selectTarget: 'Select a clear point on the map',
    invalidTarget: 'Select a point inside a room, outside restricted zones',
    sendTarget: 'Send to point',
    navigationSending: 'Sending destination…',
    navigationAccepted: 'Command acknowledged. Waiting to verify arrival. Stop is available at any time.',
    navigationUnknown: 'Navigation state is uncertain. Check the robot and press Stop.',
    navigationStopping: 'Verifying navigation stop…',
    depart: 'Leave the dock',
    departHint: 'Leave the dock: the robot drives out and stops in front of it',
    leaveSending: 'Sending leave-dock command…',
    leaveSent:
      'The robot is leaving the dock and will stop in front of it. It may announce remote control and run its fan.',
    leaveRefused: 'The leave-dock command was refused. Check the robot and try again.',
    leaveUnknown: 'Leaving the dock was not confirmed; check the robot.',
    leaveStayed: 'The robot did not leave the dock. Check it and try again.',
    arrived: 'The robot arrived.',
    steeringBlocked: 'Arrow-key driving is unavailable while this robot is coordinated across computers.',
    legacyArrival: 'Command acknowledged; arrival is not verified. Press Stop when finished.',
    dock: 'Return to charging dock',
    dockSending: 'Sending return to dock…',
    dockAccepted: 'Return to dock command acknowledged.',
    dockUnknown: 'Return to dock not verified; check robot status.',
    dockStopFirst: 'Stop point navigation before returning to the dock.',
    reverseUnavailable: 'Reverse is not yet verified on this model and is disabled.',
    ready: 'Ready',
    arming: 'Checking availability…',
    holding: 'Sending direction…',
    stopping: 'Waiting for stop acknowledgement…',
    acknowledged: 'The stop command was acknowledged.',
    uncertain:
      'Stop could not be verified. Check the robot. Driving and other motion commands are blocked while the stop is uncertain.',
    blocked: 'The robot must be idle and off its dock.',
    recover: 'Verify the docked robot',
    checking: 'Checking the robot…',
    recovered: 'The robot was verified on its dock and the interlock was cleared.',
    recoveryFailed: 'The robot could not be verified at rest on its dock. The interlock remains active.',
    recoveryTitle: 'Verify safety at the dock',
    recoverySteps: [
      'Check in person that the robot has come to a complete stop.',
      'Power the robot off and back on.',
      'Place the robot on its charging dock by hand and wait for the dock to finish any activity.',
    ],
    confirmDock: 'I am with the robot and completed all steps',
    confirmCheck: 'Check status',
    cancel: 'Cancel',
    readOnly: 'HomeHub will read the robot and dock status.',
  },
};

// Refusal reasons the service names for a leave-dock request; the page's own texts explain them.
const leaveReasons: ReadonlySet<string> = new Set([
  'coordinationUnknown',
  'activeRunConflict',
  'admissionBusy',
  'mapHoldConflict',
  'mapRestorePending',
  'robotNotReady',
  'requestExpired',
]);
type Hold = {
  direction: Direction;
  input: string;
  arm?: Promise<{ lease: string }>;
  lease?: string;
  sequence: number;
  timer?: number;
  wake?: () => void;
};
const heartbeatMs = 200;

type Destination = { mapId: string; revision: string; point: Point };
type NavigationState =
  'ready' | 'navigationSending' | 'navigationAccepted' | 'navigationUnknown' | 'navigationStopping';
export function ManualDrive({
  device,
  csrf,
  path,
  online,
  lang,
  t,
  map,
  host,
  stationHost,
  targetMap,
  canNavigate,
  canStopNavigation,
  navigate,
  stopNavigation,
  canDock,
  returningToDock,
  atDock,
  dock,
  steeringBlocked,
}: {
  device: string;
  csrf: string;
  path: string;
  online: boolean;
  lang: Language;
  t: (key: TextKey) => string;
  host: HTMLElement | null;
  stationHost: HTMLElement | null;
  steeringBlocked?: boolean;
  map: (options: { headerAction: ReactNode; targetSelection: DriveTarget }) => ReactNode;
  targetMap?: { id: string; revision: string };
  canNavigate: boolean;
  canStopNavigation: boolean;
  navigate: (target: Destination) => Promise<Receipt | undefined>;
  stopNavigation: () => Promise<Receipt | undefined>;
  canDock: boolean;
  returningToDock: boolean;
  atDock: boolean;
  dock: () => Promise<Receipt | undefined>;
}) {
  const [available, setAvailable] = useState(false);
  const [reverseAvailable, setReverseAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  const [pressed, setPressed] = useState<Direction>();
  const [state, setState] = useState<DriveState>('ready');
  const [recovery, setRecovery] = useState<'' | 'checking' | 'recovered' | 'recoveryFailed'>('');
  const [confirmation, setConfirmation] = useState<null | boolean>(null);
  const current = useRef<Hold | undefined>(undefined);
  const pendingStop = useRef<Promise<boolean> | undefined>(undefined);
  const pad = useRef<HTMLDivElement>(null);
  const launcher = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const unavailable = useRef(false);
  const messages = labels[lang];
  const [goToAvailable, setGoToAvailable] = useState(false);
  const [picking, setPicking] = useState(false);
  const [leaveDockAvailable, setLeaveDockAvailable] = useState(false);
  const [leaveNotice, setLeaveNotice] = useState<
    'leaveSending' | 'leaveSent' | 'leaveRefused' | 'leaveUnknown' | 'leaveStayed'
  >();
  const [leaveReason, setLeaveReason] = useState<TextKey>();
  const leaveInProgress = useRef(false);
  const [arrivalHandoff, setArrivalHandoff] = useState(false);
  const [arrivalCommand, setArrivalCommand] = useState<string>();
  const [arrived, setArrived] = useState(false);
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
  const motionBusy =
    dockBusy ||
    leaving ||
    returningToDock ||
    (!atDock && (dockNotice === 'dockAccepted' || dockNotice === 'dockUnknown'));
  useEffect(() => {
    if (atDock && !dockBusy) setDockNotice(undefined);
  }, [atDock, dockBusy]);
  // Off the dock and idle: the exit is over. Still docked a minute later: it did not leave.
  useEffect(() => {
    if (leaveNotice === 'leaveSent' && !atDock && canDock) setLeaveNotice(undefined);
  }, [leaveNotice, atDock, canDock]);
  useEffect(() => {
    if (leaveNotice !== 'leaveSent') return;
    const timer = window.setTimeout(() => setLeaveNotice(atDock ? 'leaveStayed' : undefined), 60_000);
    return () => window.clearTimeout(timer);
  }, [leaveNotice, atDock]);
  const controlsAtRest =
    !pressed && state !== 'stopping' && state !== 'uncertain' && state !== 'arming' && state !== 'holding';
  const dockEnabled = online && canDock && !motionBusy && !navBlocked && controlsAtRest;
  const leaveEnabled = online && atDock && leaveDockAvailable && !motionBusy && !navBlocked && controlsAtRest;
  const canPick =
    !motionBusy &&
    goToAvailable &&
    online &&
    canNavigate &&
    Boolean(targetMap) &&
    !navBlocked &&
    !pressed &&
    state !== 'stopping' &&
    state !== 'uncertain' &&
    state !== 'arming' &&
    state !== 'holding';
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
      if (controller.signal.aborted || sequence !== navSequence.current || performance.now() >= deadline) return;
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
  async function sendDock() {
    if (
      !dockEnabled ||
      dockInProgress.current ||
      current.current ||
      pendingStop.current ||
      unavailable.current ||
      navigationRef.current !== 'ready'
    )
      return;
    dockInProgress.current = true;
    const sequence = ++dockSequence.current;
    setDockBusy(true);
    setDockNotice('dockSending');
    setPicking(false);
    setDestination(undefined);
    setInvalidTarget(false);
    try {
      const receipt = await dock().catch(() => undefined);
      if (sequence === dockSequence.current)
        setDockNotice(
          receipt?.status === 'accepted' || receipt?.status === 'verified' ? 'dockAccepted' : 'dockUnknown',
        );
    } finally {
      dockInProgress.current = false;
      setDockBusy(false);
    }
  }
  async function sendLeave() {
    if (
      !leaveEnabled ||
      leaveInProgress.current ||
      dockInProgress.current ||
      current.current ||
      pendingStop.current ||
      unavailable.current ||
      navigationRef.current !== 'ready'
    )
      return;
    leaveInProgress.current = true;
    setDockNotice(undefined);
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
      if (error instanceof ApiError && leaveReasons.has(error.message)) setLeaveReason(error.message as TextKey);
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
      setState(next);
      pendingStop.current = undefined;
      return next !== 'uncertain';
    });
    pendingStop.current = completion;
  }, [release]);

  useEffect(() => {
    const controller = new AbortController();
    let retry: number | undefined;
    const sequence = navSequence.current;
    const check = () =>
      void read(path, decodeDriveStatus, 'GET', undefined, undefined, controller.signal).then(
        value => {
          if (controller.signal.aborted) return;
          setAvailable(value.available === true);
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
    const keyup = (event: KeyboardEvent) => {
      if (current.current?.input === event.key) stop();
    };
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
  }, [stop]);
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
      setOpen(false);
      setConfirmation(null);
    }
  }, [host, stop]);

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
      dockInProgress.current ||
      motionBusy
    )
      return;
    setDockNotice(undefined);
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
      setPressed(direction);
      active.wake?.();
      return;
    }
    const hold: Hold = { direction, input, sequence: 0 };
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
      hold.arm = read(path, decodeDriveLease, 'POST', { action: 'arm', device }, csrf, AbortSignal.timeout(6000));
      const { lease } = await hold.arm;
      if (current.current !== hold) return; // stop() owns cleanup of this arm.
      hold.lease = lease;
      let inFlight = false;
      const renew = async () => {
        if (current.current !== hold || inFlight) return;
        window.clearTimeout(hold.timer);
        inFlight = true;
        const started = performance.now();
        const sentDirection = hold.direction;
        try {
          const result = await read(
            path,
            decodeDriveHold,
            'POST',
            { action: 'hold', lease, direction: sentDirection, sequence: ++hold.sequence },
            csrf,
            AbortSignal.timeout(500),
          );
          if (result.accepted !== true) throw new Error('hold not accepted');
          if (current.current !== hold) return;
          setState('holding');
        } catch {
          if (current.current === hold) stop();
        } finally {
          inFlight = false;
        }
        if (current.current !== hold) return;
        // Send a changed intent immediately after the outstanding request. Do
        // not queue old directions or let two requests race at the server.
        const delay = sentDirection !== hold.direction ? 0 : Math.max(0, heartbeatMs - (performance.now() - started));
        hold.timer = window.setTimeout(() => void renew(), delay);
      };
      hold.wake = () => {
        if (!inFlight) void renew();
      };
      void renew();
    } catch {
      if (current.current === hold) {
        current.current = undefined;
        setPressed(undefined);
        setState(unavailable.current ? 'uncertain' : 'blocked');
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
  const recoveryButton = (state === 'uncertain' || navigation === 'navigationUnknown') && (
    <button
      type="button"
      className="secondary-button"
      disabled={!online || recovery === 'checking'}
      onClick={() => setConfirmation(false)}
    >
      {messages.recover}
    </button>
  );
  const recoveryStatus = recovery && <p role="status">{messages[recovery]}</p>;
  const close = () => {
    stop();
    setPicking(false);
    if (navigationRef.current === 'navigationStopping') return;
    if (navigationRef.current !== 'ready' && canStopNavigation && !navigationStopFailed.current) {
      void stopTarget(true);
      return;
    }
    setOpen(false);
  };
  const stopAll = () => {
    stop();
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
  const navigationTools = (
    <div className="drive-target-tools">
      <button
        type="button"
        className="icon-button"
        aria-label={messages.target}
        title={goToAvailable ? messages.target : messages.targetDisabled}
        aria-pressed={picking}
        disabled={!canPick}
        onClick={() => {
          setPicking(value => !value);
          setDestination(undefined);
          setInvalidTarget(false);
        }}
      >
        <MapPin size={19} />
      </button>
      {atDock ? (
        leaveDockAvailable && (
          <button
            type="button"
            className="icon-button"
            aria-label={messages.depart}
            title={messages.departHint}
            disabled={!leaveEnabled}
            onClick={() => void sendLeave()}
          >
            <LogOut size={19} />
          </button>
        )
      ) : (
        <button
          type="button"
          className="icon-button"
          aria-label={messages.dock}
          title={navBlocked ? messages.dockStopFirst : messages.dock}
          disabled={!dockEnabled}
          onClick={() => void sendDock()}
        >
          <House size={19} />
        </button>
      )}
      {picking && selectedTarget && (
        <button type="button" className="primary-button" disabled={!canPick} onClick={() => void sendTarget()}>
          {messages.sendTarget}
        </button>
      )}
    </div>
  );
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
  return (
    <>
      {stationHost &&
        !open &&
        createPortal(
          <div className="drive-header-actions">
            {atDock ? (
              leaveDockAvailable && (
                <button
                  type="button"
                  className="icon-button"
                  aria-label={messages.depart}
                  title={messages.departHint}
                  disabled={!leaveEnabled}
                  onClick={() => void sendLeave()}
                >
                  <LogOut size={17} />
                </button>
              )
            ) : (
              <button
                type="button"
                className="icon-button"
                aria-label={messages.dock}
                title={messages.dock}
                disabled={!dockEnabled}
                onClick={() => void sendDock()}
              >
                <House size={17} />
              </button>
            )}
          </div>,
          stationHost,
        )}
      {host &&
        createPortal(
          <>
            {(available || navBlocked) && (
              <button
                type="button"
                ref={launcher}
                className="drive-launcher"
                disabled={!online}
                onClick={() => setOpen(true)}
              >
                <Gamepad2 size={20} aria-hidden="true" />
                <span>{messages.title}</span>
              </button>
            )}
            {!open && (state === 'uncertain' || navBlocked) && (
              <>
                <p role="alert">{navBlocked ? messages.navigationUnknown : messages.uncertain}</p>
                {recoveryButton}
              </>
            )}
            {!open && dockNotice && <p role="status">{messages[dockNotice]}</p>}
            {!open && leaveNotice && (
              <p
                role={
                  leaveNotice === 'leaveRefused' || leaveNotice === 'leaveUnknown' || leaveNotice === 'leaveStayed'
                    ? 'alert'
                    : 'status'
                }
              >
                {leaveNotice === 'leaveRefused' && leaveReason ? t(leaveReason) : messages[leaveNotice]}
              </p>
            )}
            {!open && recoveryStatus}
          </>,
          host,
        )}
      {confirmation !== null && (
        <Modal title={messages.recoveryTitle} closeLabel={messages.close} close={() => setConfirmation(null)}>
          <ol className="drive-recovery-steps">
            {messages.recoverySteps.map(step => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          <p>{messages.readOnly}</p>
          <label className="drive-recovery-confirm">
            <input type="checkbox" checked={confirmation} onChange={event => setConfirmation(event.target.checked)} />
            {messages.confirmDock}
          </label>
          <div className="drive-recovery-actions">
            <button type="button" className="secondary-button" onClick={() => setConfirmation(null)}>
              {messages.cancel}
            </button>
            <button
              type="button"
              className="primary-button"
              onClick={() => void verifyDock()}
              disabled={!confirmation || !online}
            >
              {messages.confirmCheck}
            </button>
          </div>
        </Modal>
      )}
      {open && confirmation === null && (
        <Modal
          title={messages.title}
          closeLabel={messages.close}
          close={close}
          className="drive-modal"
          initialFocusRef={pad}
        >
          <div className="drive-map">{map({ headerAction: navigationTools, targetSelection })}</div>
          <div className="drive-console">
            <div className="drive-console-copy">
              <p className="drive-instructions">{messages.instructions}</p>
              {steeringBlocked && <p className="drive-instructions">{messages.steeringBlocked}</p>}
              {!steeringBlocked && !reverseAvailable && (
                <p className="drive-instructions">{messages.reverseUnavailable}</p>
              )}
              {dockNotice && (
                <p className="drive-target-status" role={dockNotice === 'dockUnknown' ? 'alert' : 'status'}>
                  {messages[dockNotice]}
                </p>
              )}
              {leaveNotice && (
                <p
                  className="drive-target-status"
                  role={
                    leaveNotice === 'leaveRefused' || leaveNotice === 'leaveUnknown' || leaveNotice === 'leaveStayed'
                      ? 'alert'
                      : 'status'
                  }
                >
                  {leaveNotice === 'leaveRefused' && leaveReason ? t(leaveReason) : messages[leaveNotice]}
                </p>
              )}
              {navigationStatus && (
                <p
                  className="drive-target-status"
                  role={navigation === 'navigationUnknown' ? 'alert' : 'status'}
                  data-uncertain={navigation === 'navigationUnknown'}
                >
                  {navigationStatus}
                </p>
              )}
              {arrived && !navBlocked && (
                <p role="status" className="drive-target-status">
                  {messages.arrived}
                </p>
              )}
              {!navBlocked && (
                <p className="drive-status" data-state={state} role={state === 'uncertain' ? 'alert' : 'status'}>
                  <i aria-hidden="true" />
                  {messages[state]}
                </p>
              )}
              {recoveryButton}
              {recoveryStatus}
            </div>
            <div
              ref={pad}
              className="manual-drive-pad"
              dir="ltr"
              tabIndex={0}
              role="group"
              aria-label={messages.title}
              onBlur={event => {
                if (!event.currentTarget.contains(event.relatedTarget)) stop();
              }}
              onKeyDown={event => {
                const direction = keys.get(event.key);
                if (event.key === ' ') {
                  event.preventDefault();
                  stopAll();
                  return;
                }
                if (!direction) return;
                event.preventDefault();
                if (!event.repeat) void start(direction, event.key);
              }}
            >
              {directions.map(([direction, Icon]) => (
                <button
                  key={direction}
                  type="button"
                  className="drive-direction"
                  data-direction={direction}
                  data-held={pressed === direction || undefined}
                  aria-label={messages[direction]}
                  title={
                    direction === 'reverse' && !reverseAvailable ? messages.reverseUnavailable : messages[direction]
                  }
                  disabled={
                    steeringBlocked ||
                    !online ||
                    !available ||
                    picking ||
                    navBlocked ||
                    motionBusy ||
                    state === 'uncertain' ||
                    (direction === 'reverse' && !reverseAvailable)
                  }
                  onPointerDown={event => {
                    if (event.button !== 0 || !event.isPrimary) return;
                    event.preventDefault();
                    pad.current?.focus({ preventScroll: true });
                    event.currentTarget.setPointerCapture(event.pointerId);
                    void start(direction, `pointer:${event.pointerId}`);
                  }}
                  onPointerUp={event => {
                    if (current.current?.input === `pointer:${event.pointerId}`) stop();
                  }}
                  onPointerCancel={event => {
                    if (current.current?.input === `pointer:${event.pointerId}`) stop();
                  }}
                  onLostPointerCapture={event => {
                    if (current.current?.input === `pointer:${event.pointerId}`) stop();
                  }}
                  onContextMenu={event => event.preventDefault()}
                >
                  <Icon size={21} aria-hidden="true" />
                </button>
              ))}
              <button
                type="button"
                className="manual-drive-stop"
                onPointerDown={stop}
                onClick={stopAll}
                disabled={navBlocked && (!canStopNavigation || navigation === 'navigationStopping')}
              >
                <Square size={19} fill="currentColor" aria-hidden="true" />
                <span>{messages.stop}</span>
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
