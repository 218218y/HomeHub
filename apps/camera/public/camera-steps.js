// A camera's motor knows only single steps. This makes one movement of them: every press is a step, also when presses
// come faster than the camera answers, and a button that is held goes on stepping until it is released.

/** How long a press lasts before it counts as held. */
export const holdDelay = 350;
/** Steps that may wait for the camera. More of them would move it long after the last press. */
export const mostWaiting = 5;

/**
 * @template {string} Direction
 * @param {(direction: Direction) => Promise<boolean>} send One step. False ends the movement: the step was not confirmed.
 * @param {(moving: boolean) => void} [changed]
 */
export function cameraSteps(send, changed) {
  /** @type {{direction: Direction, steps: number} | undefined} */
  let waiting;
  /** @type {Direction | undefined} */
  let held;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let holding;
  let moving = false;

  function next() {
    if (!waiting?.steps) return held;
    waiting.steps--;
    return waiting.direction;
  }
  async function run() {
    if (moving) return;
    moving = true;
    changed?.(true);
    try {
      for (let direction = next(); direction; direction = next()) if (!(await send(direction))) stop();
    } finally {
      moving = false;
      changed?.(false);
    }
  }
  /** @param {Direction} direction */
  function press(direction) {
    release();
    // Another direction takes the place of the steps that still wait, so that the camera turns back at once.
    if (waiting?.direction !== direction) waiting = { direction, steps: 0 };
    waiting.steps = Math.min(waiting.steps + 1, mostWaiting);
    holding = setTimeout(() => {
      held = direction;
      void run();
    }, holdDelay);
    void run();
  }
  function release() {
    clearTimeout(holding);
    held = undefined;
  }
  /** Ends the movement. A step that was already sent cannot be taken back. */
  function stop() {
    release();
    waiting = undefined;
  }
  return { press, release, stop };
}
