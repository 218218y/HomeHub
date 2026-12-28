import { isUuid, jsonObject } from './control-plane.mts';
import { dreameRunFence } from './dreame-lan.mts';
import type { RunLedger } from './dreame-run-ledger.mts';
import type { Context } from './dreame-run-protocol.mts';
import { grantStage } from './dreame-run-state.mts';
import type { RunState } from './dreame-run-state.mts';
import type { RunView } from './dreame-run-view.mts';

/** Tells the cloud what this computer's engine can do, and renews the lease of the run it owns. */
export class RunPresence {
  readonly #state: RunState;
  readonly #ledger: RunLedger;
  readonly #view: RunView;
  #unavailable: { engine: string; at: number } | null = null;

  constructor(state: RunState, ledger: RunLedger, view: RunView) {
    this.#state = state;
    this.#ledger = ledger;
    this.#view = view;
  }

  async pulse(context: Context, idle = false) {
    const status = jsonObject(await context.bridge.readiness());
    const engine = status.engine;
    if (!isUuid(engine)) throw new Error('Dreame recovery bridge is unavailable');
    if (status.ready !== true) {
      this.#state.health = null;
      // Reporting "unavailable" deletes this computer's readiness row, and a missing row already
      // means unavailable, so repeating it every few seconds changes nothing.
      const known = this.#unavailable;
      if (known && known.engine === engine && performance.now() - known.at < 60_000) return;
      await this.#state.rpc(context, { operation: 'unavailable', generation: engine });
      this.#unavailable = { engine, at: performance.now() };
      return;
    }
    const returned = this.#unavailable !== null;
    this.#unavailable = null;
    const canExecuteExtended = status.regularPlans === true && (await this.#ledger.supportsExtendedPlans(context));
    const mapHold =
      status.mapHoldProtocol === 1 &&
      canExecuteExtended &&
      status.stopDispatch === 2 &&
      (await this.#ledger.supports(context, 'mapHold'));
    const guarded = mapHold && status.shortcutProtocol === 2 && (await this.#ledger.supports(context, 'shortcut'));
    const area = guarded && status.regularAreaProtocol === 1 && (await this.#ledger.supports(context, 'area'));
    const event = area
      ? 'area-plan-v1'
      : guarded
        ? 'shortcut-v2'
        : mapHold
          ? 'regular-plan-map-hold-v1'
          : canExecuteExtended
            ? status.stopDispatch === 2
              ? 'regular-plan-stop-v2'
              : 'regular-plan-v1'
            : status.regularRooms === true
              ? 'regular-rooms-v1'
              : undefined;
    await this.#state.rpc(context, { operation: 'presence', generation: engine, ...(event ? { event } : {}) });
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
}
