import type { Direction, DriveLink, DriveStep } from './driveLink';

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

/** Ahead or back, or left or right: of the arrows on one axis, the one pressed last counts. */
type Axis<T extends Direction> = {
  arrow?: T;
  held: boolean;
  /** Counts the presses. One that the engine did not answer yet is still sent after its release. */
  press: number;
  sentPress: number;
  movingSince?: number;
};
type Travel = 'forward' | 'reverse';
type Turn = 'left' | 'right';

const axis = <T extends Direction>(): Axis<T> => ({ held: false, press: 0, sentPress: 0 });
const isTurn = (direction: Direction): direction is Turn => direction === 'left' || direction === 'right';
const isTravel = (direction: Direction): direction is Travel => !isTurn(direction);
/** The arrow of this axis that is to be sent now. */
const wanted = <T extends Direction>(one: Axis<T>) => (one.held || one.sentPress < one.press ? one.arrow : undefined);

/** Follows the arrows that are down. Letting go of the newer one goes back to the older one. */
function follow<T extends Direction>(one: Axis<T>, held: T[]) {
  const newest = held.at(-1);
  if (newest !== undefined && (!one.held || one.arrow !== newest)) {
    one.arrow = newest;
    one.movingSince = undefined;
    ++one.press;
  }
  one.held = newest !== undefined;
}

type Hold = {
  link: DriveLink;
  /** The keys and the pointers that are down, the newest last. None: the robot rests in remote control. */
  held: Map<string, Direction>;
  travel: Axis<Travel>;
  turn: Axis<Turn>;
  releasedAt: number;
  /** Rests answered since the last movement. */
  rests: number;
  arm?: ReturnType<DriveLink['arm']>;
  lease?: string;
  sequence: number;
  timer?: number;
  restTimer?: number;
  wake?: () => void;
};

function steer(hold: Hold) {
  const arrows = [...hold.held.values()];
  follow(hold.travel, arrows.filter(isTravel));
  follow(hold.turn, arrows.filter(isTurn));
}

/** The movement that the arrows ask for at this moment. None: the robot is to stand. */
function movement({ travel, turn }: Hold, now: number): DriveStep | undefined {
  const part = <T extends Direction>(one: Axis<T>) => {
    const arrow = wanted(one);
    if (arrow === undefined) return undefined;
    one.movingSince ??= now;
    return { arrow, pace: now - one.movingSince < gentleMs ? ('gentle' as const) : ('full' as const) };
  };
  const ahead = part(travel);
  const side = part(turn);
  if (!ahead) return side && { direction: side.arrow, pace: side.pace };
  return {
    direction: ahead.arrow,
    pace: ahead.pace,
    ...(side ? { steer: { side: side.arrow, pace: side.pace } } : {}),
  };
}

/** What a drive tells the window that shows it. */
export type DriveReport = {
  state: (next: DriveState) => void;
  pressed: (directions: Direction[]) => void;
  /** The engine accepted a movement. */
  moved: () => void;
  /** The robot stands after a movement. */
  stopped: () => void;
  /** The engine did not permit the drive. */
  refused: (error: unknown) => void;
};

/**
 * One drive by hand: permission, heartbeat, rest and stop. Only one arm/stop transaction runs at a
 * time, also when the arrow is released while the permission is on its way. Arrows on both axes drive
 * together: an arrow to the side bends the way, and the robot drives on. After an unconfirmed stop nothing is sent until `recovered`.
 */
export function driveHold(report: DriveReport) {
  let current: Hold | undefined;
  let stopping: Promise<boolean> | undefined;
  let uncertain = false;

  function stop() {
    const hold = current;
    if (!hold) return;
    current = undefined;
    report.pressed([]);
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
    if (!hold?.held.delete(input)) return;
    steer(hold);
    report.pressed([...hold.held.values()]);
    if (!hold.held.size) {
      hold.releasedAt = performance.now();
      hold.restTimer = window.setTimeout(stop, restMs);
    }
    hold.wake?.();
  }

  function beat(hold: Hold, lease: string) {
    let inFlight = false;
    const { travel, turn } = hold;
    const moving = () => wanted(travel) !== undefined || wanted(turn) !== undefined;
    /** Changes with every press and release that matters to the robot. */
    const intent = () => [travel.press, wanted(travel), turn.press, wanted(turn)].join();
    const renew = async () => {
      if (current !== hold || inFlight) return;
      window.clearTimeout(hold.timer);
      inFlight = true;
      const started = performance.now();
      const step = movement(hold, started);
      const asked = intent();
      const presses = { travel: travel.press, turn: turn.press };
      const sequence = ++hold.sequence;
      try {
        const result = await (step ? hold.link.hold(lease, step, sequence) : hold.link.rest(lease, sequence));
        if (result.accepted !== true) throw new Error('hold not accepted');
        if (current !== hold) return;
        if (step) {
          travel.sentPress = presses.travel;
          turn.sentPress = presses.turn;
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
      const delay = asked !== intent() ? 0 : Math.max(0, heartbeatMs - (performance.now() - started));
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
      if (active.held.get(input) === direction) return;
      active.held.delete(input);
      active.held.set(input, direction);
      steer(active);
      window.clearTimeout(active.restTimer);
      report.pressed([...active.held.values()]);
      active.wake?.();
      return;
    }
    const hold: Hold = {
      link,
      held: new Map([[input, direction]]),
      travel: axis(),
      turn: axis(),
      releasedAt: 0,
      rests: 0,
      sequence: 0,
    };
    steer(hold);
    current = hold;
    report.pressed([direction]);
    if (stopping) {
      const stopped = await stopping;
      if (current !== hold) return;
      if (!stopped || uncertain) {
        current = undefined;
        report.pressed([]);
        return;
      }
    }
    report.state('arming');
    try {
      hold.arm = link.arm();
      const { lease } = await hold.arm;
      if (current !== hold) return; // stop() ends this permission.
      hold.lease = lease;
      if (!hold.held.size && performance.now() - hold.releasedAt > touchMs) stop();
      else beat(hold, lease);
    } catch (error) {
      if (current !== hold) return;
      current = undefined;
      report.pressed([]);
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
    get reversing() {
      return current !== undefined && wanted(current.travel) === 'reverse';
    },
    /** An arrow is down now. */
    get held() {
      return current !== undefined && current.held.size > 0;
    },
  };
}
