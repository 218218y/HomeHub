import { isUuid, jsonObject } from './control-plane.mts';
import { dreameRunFence } from './dreame-lan.mts';
import type { Context } from './dreame-run-protocol.mts';
import { grantStage } from './dreame-run-state.mts';
import type { RunState } from './dreame-run-state.mts';
import type { RunView } from './dreame-run-view.mts';

// While a run is in play the cloud counts a computer as ready for ten seconds after its report. At rest
// a report stands for more than five minutes, and the start of a run asks every computer to report again.
const reportEvery = { inPlay: 3_000, atRest: 300_000 };
type Report = { context: Context; engine: string; event: string | undefined; at: number };

/** Tells the cloud what this computer's engine can do, and renews the lease of the run it owns. */
export class RunPresence {
  readonly #state: RunState;
  readonly #view: RunView;
  #unavailable: { engine: string; at: number } | null = null;
  #reported: Report | null = null;

  constructor(state: RunState, view: RunView) {
    this.#state = state;
    this.#view = view;
  }

  async pulse(context: Context, idle = false) {
    const status = jsonObject(await context.bridge.readiness());
    const engine = status.engine;
    if (!isUuid(engine)) throw new Error('Dreame recovery bridge is unavailable');
    if (status.ready !== true) {
      this.#state.health = null;
      this.#reported = null;
      // Reporting "unavailable" deletes this computer's readiness row, and a missing row already
      // means unavailable, so repeating it changes nothing.
      const known = this.#unavailable;
      if (known && known.engine === engine && performance.now() - known.at < 300_000) return;
      await this.#state.rpc(context, { operation: 'unavailable', generation: engine });
      this.#unavailable = { engine, at: performance.now() };
      return;
    }
    const returned = this.#unavailable !== null;
    this.#unavailable = null;
    // An engine that lacks one of the protocols is an installation that was not updated: it is not
    // offered any work. One that cannot send a Stop at the moment only cleans without a held map.
    const complete =
      status.regularPlans === true &&
      status.mapHoldProtocol === 1 &&
      status.shortcutProtocol === 2 &&
      status.regularAreaProtocol === 1;
    const mapHold = complete && status.stopDispatch === 2;
    const event = mapHold ? 'area-plan-v1' : complete ? 'regular-plan-v1' : undefined;
    await this.#report(context, engine, event, idle ? reportEvery.atRest : reportEvery.inPlay);
    // The app here was last told that no computer is ready, and would otherwise hear of the change
    // only at the next slow read, up to half a minute after the robot became free.
    if (returned) this.#view.outdated();
    this.#state.health = {
      engine,
      until: performance.now() + (idle ? 8500 : 6500),
      stageIntent: status.stageIntentProtocol === 1,
      mapHold,
      endedShortcut: status.endedShortcut,
    };
    const run = this.#state.run;
    const active = this.#state.active;
    if (
      !run ||
      this.#state.closed ||
      run.owner !== context.node ||
      run.generation !== engine ||
      (run.mapHold && (!mapHold || (run.mapHeld && run.state !== 'cancel_review'))) ||
      (run.state === 'dispatching' &&
        (!active ||
          active.engine !== engine ||
          active.link.run !== run.runId ||
          active.link.epoch !== run.epoch ||
          active.link.stage !== run.stage)) ||
      (run.state !== 'ready' &&
        run.state !== 'dispatching' &&
        !(['review', 'cancel_review'].includes(run.state) && (run.pendingHistory || run.recovery)))
    )
      return;
    const started = performance.now();
    const renewed = await this.#state.rpc(context, { ...dreameRunFence(run), operation: 'renew' }).catch(() => null);
    if (
      !renewed ||
      this.#state.closed ||
      renewed.owner !== context.node ||
      renewed.runId !== run.runId ||
      renewed.epoch !== run.epoch ||
      renewed.stage !== run.stage ||
      renewed.version !== run.version ||
      renewed.state !== run.state ||
      this.#state.readyEngine() !== engine
    )
      return;
    if (
      active &&
      run.state === 'dispatching' &&
      this.#state.run?.version === run.version &&
      this.#state.run?.state === run.state
    )
      await grantStage(this.#state, context, renewed, active.link, started);
  }

  async #report(context: Context, engine: string, event: string | undefined, every: number) {
    const last = this.#reported;
    const now = performance.now();
    if (last && last.engine === engine && last.event === event && now - last.at < every) return;
    this.#reported = null;
    await this.#state.rpc(context, { operation: 'presence', generation: engine, ...(event ? { event } : {}) });
    this.#reported = { context, engine, event, at: now };
  }

  /** The others need not wait for the last report of a computer that is being closed. */
  async leave() {
    const last = this.#reported;
    this.#reported = null;
    if (last)
      await this.#state.rpc(last.context, { operation: 'unavailable', generation: last.engine }).catch(() => {});
  }
}
