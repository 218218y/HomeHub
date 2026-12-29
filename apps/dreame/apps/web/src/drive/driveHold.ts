import type { Direction, DriveLink } from './driveLink';

export type DriveState =
  'ready' | 'arming' | 'holding' | 'resting' | 'stopping' | 'acknowledged' | 'uncertain' | 'blocked';

const heartbeatMs = 200;
// A press moves gently for this long, so a short touch is a small movement.
const gentleMs = 550;
// How long a released robot goes on cleaning where it stands.
const restMs = 20_000;
// So many answered rests after a movement, the robot has carried out its stop.
const stillAfter = 5;
// A touch from longer ago is not carried out when the permission to drive finally arrives.
const touchMs = 3_000;

type Hold = {
  link: DriveLink;
  direction: Direction;
  /** The key or the pointer that is down. None: released, and the robot rests in remote control. */
  input?: string;
  releasedAt: number;
  /** Counts the presses. One that the engine did not answer yet is still sent after its release. */
  press: number;
  sentPress: number;
  movingSince?: number;
  /** Rests answered since the last movement. */
  rests: number;
  arm?: ReturnType<DriveLink['arm']>;
  lease?: string;
  sequence: number;
  timer?: number;
  restTimer?: number;
  wake?: () => void;
};

/** What a drive tells the window that shows it. */
export type DriveReport = {
  state: (next: DriveState) => void;
  pressed: (direction: Direction | undefined) => void;
  /** The engine accepted a movement. */
  moved: () => void;
  /** The robot stands after a movement. */
  stopped: () => void;
  /** The engine did not permit the drive. */
  refused: (error: unknown) => void;
};

/**
 * One drive by hand: permission, heartbeat, rest and stop. Only one arm/stop transaction runs at a
 * time, also when the arrow is released while the permission is on its way. A new arrow may wait for
 * the one before it and never passes it. After an unconfirmed stop nothing is sent until `recovered`.
 */
export function driveHold(report: DriveReport) {
  let current: Hold | undefined;
  let stopping: Promise<boolean> | undefined;
  let uncertain = false;

  function stop() {
    const hold = current;
    if (!hold) return;
    current = undefined;
    report.pressed(undefined);
    window.clearTimeout(hold.timer);
    window.clearTimeout(hold.restTimer);
    const { arm } = hold;
    if (!arm) {
      if (!stopping) report.state('ready');
      return;
    }
    report.state('stopping');
    stopping = (async () => {
      let lease: string;
      try {
        lease = hold.lease ?? (await arm).lease;
      } catch {
        return 'noMovement'; // Nothing moves without a permission.
      }
      return hold.link.stop(lease).catch(() => 'uncertain' as const);
    })().then(result => {
      if (result === 'uncertain') uncertain = true;
      const next = uncertain ? 'uncertain' : result === 'stopAcknowledged' ? 'acknowledged' : 'ready';
      if (next === 'acknowledged' && hold.rests < stillAfter) report.stopped();
      report.state(next);
      stopping = undefined;
      return next !== 'uncertain';
    });
  }

  /** The engine does not know whether the robot stands. */
  function doubt() {
    uncertain = true;
    stop();
    report.state('uncertain');
  }

  /** Letting go ends the movement and not the drive: the robot goes on cleaning where it stands. */
  function letGo(input: string) {
    const hold = current;
    if (hold?.input !== input) return;
    hold.input = undefined;
    hold.releasedAt = performance.now();
    report.pressed(undefined);
    hold.restTimer = window.setTimeout(stop, restMs);
    hold.wake?.();
  }

  function beat(hold: Hold, lease: string) {
    let inFlight = false;
    const moving = () => hold.input !== undefined || hold.sentPress < hold.press;
    const renew = async () => {
      if (current !== hold || inFlight) return;
      window.clearTimeout(hold.timer);
      inFlight = true;
      const started = performance.now();
      const { press } = hold;
      const move = moving();
      if (move) hold.movingSince ??= started;
      const sequence = ++hold.sequence;
      const pace = started - (hold.movingSince ?? started) < gentleMs ? 'gentle' : 'full';
      try {
        const result = await (move
          ? hold.link.hold(lease, hold.direction, sequence, pace)
          : hold.link.rest(lease, sequence));
        if (result.accepted !== true) throw new Error('hold not accepted');
        if (current !== hold) return;
        if (move) {
          hold.sentPress = press;
          hold.rests = 0;
          report.moved();
        } else if (++hold.rests === stillAfter) report.stopped();
        report.state(moving() ? 'holding' : 'resting');
      } catch {
        if (current === hold) stop();
      } finally {
        inFlight = false;
      }
      if (current !== hold) return;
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
  }

  async function press(link: DriveLink, direction: Direction, input: string) {
    const active = current;
    if (active) {
      // The newest held direction owns the lease. Releasing an older key does
      // not stop the newer direction; releasing the owner always stops.
      if (active.input === input && active.direction === direction) return;
      active.input = input;
      active.direction = direction;
      active.movingSince = undefined;
      ++active.press;
      window.clearTimeout(active.restTimer);
      report.pressed(direction);
      active.wake?.();
      return;
    }
    const hold: Hold = { link, direction, input, releasedAt: 0, press: 1, sentPress: 0, rests: 0, sequence: 0 };
    current = hold;
    report.pressed(direction);
    if (stopping) {
      const stopped = await stopping;
      if (current !== hold) return;
      if (!stopped || uncertain) {
        current = undefined;
        report.pressed(undefined);
        return;
      }
    }
    report.state('arming');
    try {
      hold.arm = link.arm();
      const { lease } = await hold.arm;
      if (current !== hold) return; // stop() ends this permission.
      hold.lease = lease;
      if (hold.input === undefined && performance.now() - hold.releasedAt > touchMs) stop();
      else beat(hold, lease);
    } catch (error) {
      if (current !== hold) return;
      current = undefined;
      report.pressed(undefined);
      report.state(uncertain ? 'uncertain' : 'blocked');
      report.refused(error);
      void link.status(AbortSignal.timeout(1500)).then(
        status => {
          if (status.stopUncertain) doubt();
        },
        () => {},
      );
    }
  }

  return {
    press,
    letGo,
    stop,
    doubt,
    recovered() {
      uncertain = false;
      report.state('ready');
    },
    /** The last stop, while its answer is on its way. */
    get stopping() {
      return stopping;
    },
    get uncertain() {
      return uncertain;
    },
    /** Nothing is sent, held or waiting, and the last stop was confirmed. */
    get free() {
      return !current && !stopping && !uncertain;
    },
    get direction() {
      return current?.direction;
    },
    /** An arrow is down now. */
    get held() {
      return current?.input !== undefined;
    },
  };
}
