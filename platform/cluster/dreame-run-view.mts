import { isUuid } from './control-plane.mts';
import { shortcutGuard } from './dreame-run-decision.mts';
import type { RunLedger } from './dreame-run-ledger.mts';
import { planProgram } from './dreame-run-protocol.mts';
import type { Context, Run } from './dreame-run-protocol.mts';
import type { RunState } from './dreame-run-state.mts';
import type { RunStore } from './dreame-run-store.mts';
import { readSafety } from './sync-gate.mts';

type View = Parameters<Context['bridge']['project']>;
// The app treats a view older than about 15 seconds as unknown, so a proven view is repeated well
// inside that time, and one failed request is not reported as a lost ledger before it.
export const viewRepeat = 4_000;
const viewGrace = 12_000;
// The cloud announces a change of the run or of the computers that are ready. Only a computer that lost its
// power leaves without a word. Where this computer is ready itself that changes nothing for the person, and
// elsewhere the cloud is asked now and then.
const viewSafety = 300_000;

// The name is presentation only: a plan that cannot be opened here must not hide the run.
function program(context: Context, run: Run) {
  try {
    return planProgram(context.access.open(run.runId, run.checkpoint).plan);
  } catch {
    return null;
  }
}

/** What the local app shows about the ledger. */
export class RunView {
  readonly #state: RunState;
  readonly #store: RunStore;
  readonly #ledger: RunLedger;
  // The last view of the ledger given to the local app: what it showed, when it was last known to be
  // true, and when the cloud should be asked again.
  #shown: { view: View; device: string; at: number } | null = null;
  #viewAfter = 0;
  #lonely = 0;
  #viewStale = false;
  #view: Promise<void> | null = null;

  constructor(state: RunState, store: RunStore, ledger: RunLedger) {
    this.#state = state;
    this.#store = store;
    this.#ledger = ledger;
  }

  /** The refresh that is running now. */
  get work() {
    return this.#view;
  }

  /** Nothing is known without an approved connection. */
  forget() {
    this.#shown = null;
  }

  /** Asks the cloud at the next turn. */
  expire() {
    this.#viewAfter = 0;
  }

  /** What the app shows is known to be wrong. */
  outdated() {
    this.#viewStale = true;
  }

  // Keeps the local app's view of the ledger truthful and steady. The cloud is asked every turn while
  // a run is in play. When nothing is happening the head proves the last answer is still right, so
  // that answer is repeated to the app over loopback and the cloud is asked only now and then.
  refresh(context: Context, idle: boolean, waiting: boolean) {
    const now = performance.now();
    const shown = this.#shown?.device === context.access.scope.device ? this.#shown : null;
    const lost = async () => {
      if (
        (!this.#shown || performance.now() - this.#shown.at > viewGrace) &&
        !this.#state.closed &&
        !this.#store.roleChange
      )
        await context.bridge.projectUnknown?.().catch(() => {});
    };
    const track = (work: Promise<unknown>) => {
      this.#view = work
        .then(() => {})
        .catch(() => {})
        .finally(() => {
          this.#view = null;
        });
    };
    if (idle && shown && now < this.#viewAfter && !this.#viewStale) {
      if (now - shown.at < viewRepeat) return;
      track(
        context.bridge.project(...shown.view).then(() => {
          if (this.#shown === shown) shown.at = performance.now();
        }),
      );
      return;
    }
    if (waiting) {
      track(lost());
      return;
    }
    this.#viewStale = false;
    track(
      this.#publish(context).then(
        ready => {
          // A computer that becomes ready is announced. While nobody is, the cloud is asked soon and
          // then less and less often.
          this.#lonely = ready ? 0 : Math.min(readSafety, (this.#lonely || 1_250) * 4);
          this.#viewAfter =
            performance.now() + (this.#lonely || (this.#state.health === null ? viewSafety : readSafety));
        },
        async () => {
          this.#viewAfter = performance.now() + 5_000;
          await lost();
        },
      ),
    );
  }

  // Asks the cloud, shows the answer to the app and reports whether an executor is ready.
  async #publish(context: Context) {
    const run = await this.#ledger.readActive(context);
    const regularPlansAvailable = await this.#ledger.executorConfigured(context);
    const ready =
      regularPlansAvailable &&
      (await context.api.dreameReadyExtendedExecutor(context.access.scope.device).then(isUuid));
    const holder = await this.#ledger.mapHoldExecutor(context);
    const shortcutReady = holder !== null && (await this.#ledger.capableExecutor(context, 'shortcut')) === holder;
    // Only the selected observer may issue an automatic removal. A successor
    // starts its own evidence window and cannot inherit another engine's timer.
    const observer = run?.state === 'cancel_review' ? run.owner : run?.candidate;
    const guard =
      run?.shortcut && this.#store.role === 'executor' && observer === context.node
        ? shortcutGuard(run, context.access.open(run.runId, run.checkpoint))
        : null;
    const areaReady = !run && (await this.#ledger.capableExecutor(context, 'area')) !== null;
    if (this.#state.closed || this.#store.roleChange) return ready;
    const view: View = [
      run,
      regularPlansAvailable,
      ready,
      holder !== null,
      shortcutReady,
      guard,
      areaReady,
      run && program(context, run),
    ];
    await context.bridge.project(...view);
    this.#shown = { view, device: context.access.scope.device, at: performance.now() };
    return ready;
  }
}
