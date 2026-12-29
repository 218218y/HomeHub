// Reading the shared ledger, and asking which computer is ready. A ready answer is kept for a
// moment, so the views and the starts of one turn do not repeat the question.
import { isUuid, jsonObject } from './control-plane.mts';
import type { Context, HistoryTransition, Run } from './dreame-run-protocol.mts';

type Rpc = (context: Context, transition: HistoryTransition) => Promise<Run | null>;
type Kept<Value> = { device: string; until: number; value: Value };
// The protocol that each kind of guarded work needs from the computer that carries it out.
const capabilities = { shortcut: 2, area: 1 } as const;

export class RunLedger {
  #rpc: Rpc;
  #activeRead: { device: string; pending: Promise<Run | null> } | null = null;
  #configured: Kept<boolean> | null = null;
  #ready = new Map<string, Kept<string | null>>();

  constructor(rpc: Rpc) {
    this.#rpc = rpc;
  }

  // Whether any computer was given the task of running plans, ready or not. Only a person changes it.
  async executorConfigured(context: Context) {
    const device = context.access.scope.device;
    const kept = this.#configured;
    if (kept?.device === device && kept.until > performance.now()) return kept.value;
    const value = isUuid(await context.api.dreameExtendedExecutor(device));
    this.#configured = { device, value, until: performance.now() + (value ? 300_000 : 30_000) };
    return value;
  }

  async #executor(context: Context, work: string, ask: (device: string) => Promise<string | null>) {
    const device = context.access.scope.device;
    const kept = this.#ready.get(work);
    if (kept?.device === device && kept.until > performance.now()) return kept.value;
    const value = await ask(device);
    this.#ready.set(work, { device, value, until: performance.now() + 2500 });
    return value;
  }

  mapHoldExecutor(context: Context) {
    return this.#executor(context, 'mapHold', device => context.api.dreameMapHoldExecutor(device));
  }

  // The computer that is ready to guard a shortcut, or to clean a selected area.
  capableExecutor(context: Context, work: keyof typeof capabilities) {
    return this.#executor(context, work, async device => {
      const { protocol, executor } = jsonObject(
        await context.api.dreameHistoryRun(device, { operation: `${work}_capability` }),
      );
      return protocol === capabilities[work] && isUuid(executor) ? executor : null;
    });
  }

  // Names the newest document of a run. An error says nothing about the run, so it is never null.
  read(context: Context, runId?: string) {
    return this.#rpc(context, { operation: 'read', ...(runId ? { runId } : {}), event: 'native-hold-v3' });
  }

  readActive(context: Context) {
    const device = context.access.scope.device;
    if (this.#activeRead?.device === device) return this.#activeRead.pending;
    const pending = this.read(context).finally(() => {
      if (this.#activeRead?.pending === pending) this.#activeRead = null;
    });
    this.#activeRead = { device, pending };
    return pending;
  }
}
