import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isUuid, jsonObject } from './control-plane.mts';
import type { RunLedger } from './dreame-run-ledger.mts';
import { mapHoldPlan, plan, stageCount } from './dreame-run-protocol.mts';
import type { Context, Plan, Run } from './dreame-run-protocol.mts';
import type { RunState } from './dreame-run-state.mts';
import type { RunStore } from './dreame-run-store.mts';
import { dreamePassPreset, dreameShortcut } from './dreame-sync.mts';

/**
 * Turns a request into a run in the cloud. The sealed plan is on disk before it is sent, so a lost
 * response is resolved with the same request ID and never starts a second cleaning.
 */
export class RunSubmission {
  readonly #state: RunState;
  readonly #store: RunStore;
  readonly #ledger: RunLedger;
  readonly #exclusive: <T>(task: () => Promise<T>) => Promise<T>;
  readonly #read: (context: Context) => Promise<Run | null>;

  constructor(
    state: RunState,
    store: RunStore,
    ledger: RunLedger,
    exclusive: <T>(task: () => Promise<T>) => Promise<T>,
    read: (context: Context) => Promise<Run | null>,
  ) {
    this.#state = state;
    this.#store = store;
    this.#ledger = ledger;
    this.#exclusive = exclusive;
    this.#read = read;
  }

  async start(context: Context, shortcut: string, executor: string, request: string | undefined, regular: boolean) {
    if (this.#store.pending) {
      if (
        this.#store.pending.mapHold ||
        this.#store.pending.shortcut !== shortcut ||
        this.#store.pending.executor !== executor ||
        this.#store.pending.regular !== regular ||
        (request !== undefined && request !== this.#store.pending.id)
      )
        throw new Error('A Dreame submission still awaits confirmation');
    } else {
      const id = request ?? randomUUID();
      const existing = request ? await this.#state.rpc(context, { operation: 'read', runId: id }) : null;
      if (existing) {
        const original = context.access.open(id, existing.checkpoint).plan;
        if (
          original.format === 4 ||
          existing.preferred !== executor ||
          original.id !== shortcut ||
          (original.format !== 2) !== regular
        )
          throw new Error('Dreame request ID was already used for another plan');
        await this.#store.saveQueue(null, id);
        this.#state.run = existing;
        this.#state.label = existing.state;
        return;
      }
      if (regular && !(await context.api.dreameRegularRoomsAvailable(context.access.scope.device)))
        throw new Error('The Dreame coordinator needs the regular room migration');
      const saved = await (regular ? context.bridge.regularPlans() : context.bridge.plans());
      if (!Array.isArray(saved)) throw new Error('Dreame plan list is unavailable');
      let chosen = saved.find(row => jsonObject(row).id === shortcut);
      if (regular) {
        const preset = dreamePassPreset(chosen, shortcut);
        if (preset.mode !== 'sweepThenMop' || jsonObject(preset.target).scope !== 'rooms') {
          if (!(await context.api.dreameExtendedExecutor(context.access.scope.device)))
            throw new Error('The Dreame coordinator needs an extended executor');
          chosen = { ...preset, format: 3 };
        }
      }
      const selected = plan({ plan: chosen, deviceProof: await context.bridge.identity(id) });
      await this.#queuePlan(context, id, executor, selected);
    }
    await this.submit(context);
  }

  async #queuePlan(context: Context, id: string, executor: string, selected: Plan) {
    const payload = selected.plan;
    await this.#store.saveQueue(
      {
        id,
        shortcut: payload.format === 4 ? payload.shortcut.id : payload.id,
        executor,
        scope: context.access.scope,
        regular: payload.format === 1 || payload.format === 3,
        extended: payload.format === 3,
        mapHold: payload.format === 4,
        total: stageCount(selected.plan),
        checkpoint: context.access.seal(id, selected),
      },
      id,
    );
  }

  /** A start from the local web page. Null means that it was refused and nothing was sent. */
  async webStart(context: Context, request: string, floor: unknown, draft: unknown) {
    if (floor !== context.access.scope.floor || this.#store.roleChange || !this.#store.role) return null;
    const payload = jsonObject(draft);
    const parsed =
      payload.format === 4
        ? mapHoldPlan(payload)
        : payload.format === 2 && isUuid(payload.id)
          ? dreameShortcut(payload, payload.id)
          : dreamePassPreset(payload, request, true);
    if (parsed.format === 4 && parsed.release && !parsed.native) return null;
    return this.#exclusive(async () => {
      const prior = await this.#state.rpc(context, { operation: 'read', runId: request });
      if (prior) {
        const original = context.access.open(request, prior.checkpoint).plan;
        return isDeepStrictEqual(original, parsed) ? 'submitted' : null;
      }
      if (this.#store.pending && this.#store.pending.id !== request) return null;
      if (!this.#store.pending) {
        const device = context.access.scope.device;
        const executor =
          payload.format === 4
            ? await context.api.dreameMapHoldExecutor?.(device)
            : payload.area != null
              ? (await this.#ledger.areaCapability(context)).ready
              : await context.api.dreameReadyExtendedExecutor(device);
        if (!executor) return null;
        const active = await this.#read(context);
        if (active && !['complete', 'cancelled'].includes(active.state)) return null;
        const selected = plan({ plan: parsed, deviceProof: await context.bridge.identity(request) });
        const pending = await context.bridge.pendingManual();
        if (pending === null || jsonObject(pending).request !== request) return null;
        await this.#queuePlan(context, request, executor, selected);
      } else if (!isDeepStrictEqual(context.access.open(request, this.#store.pending.checkpoint).plan, parsed))
        return null;
      try {
        await this.submit(context);
        return 'submitted';
      } catch (error) {
        if (
          error &&
          typeof error === 'object' &&
          'status' in error &&
          [400, 403, 409, 422].includes(Number(error.status))
        ) {
          await this.#store.saveQueue(null, this.#store.last);
          return null;
        }
        return 'unknown';
      }
    });
  }

  async submit(context: Context) {
    const entry = this.#store.pending;
    if (!entry) return;
    if (!isDeepStrictEqual(entry.scope, context.access.scope))
      throw new Error('Pending Dreame run targets another binding');
    this.#state.label = 'submissionPending';
    // Keep the same server request ID and ciphertext after a lost response.
    // A read also resolves completed runs that no longer have the active slot.
    const prior = await this.#state.rpc(context, { operation: 'read', runId: entry.id });
    const plan = context.access.open(entry.id, entry.checkpoint).plan;
    const intent = plan?.format === 4 ? plan.native : undefined;
    if (!prior && plan?.format === 4 && plan.release && (!intent || intent.expires <= Date.now())) {
      await this.#store.saveQueue(null, this.#store.last);
      throw Object.assign(Error('Expired shortcut consent'), { status: 409 });
    }
    const operation = intent
      ? 'prepare_shortcut_hold'
      : entry.mapHold
        ? 'prepare_hold'
        : plan.format === 3 && plan.area
          ? 'prepare_regular_area'
          : entry.extended
            ? 'prepare_regular_plan'
            : entry.regular
              ? 'prepare_regular_rooms'
              : 'prepare';
    const result =
      prior ??
      (await this.#state.rpc(context, {
        operation,
        runId: entry.id,
        executor: entry.executor,
        total: entry.total,
        checkpoint: entry.checkpoint,
        ...(intent ? { permit: intent.request } : {}),
      }));
    if (
      !result ||
      result.runId !== entry.id ||
      result.preferred !== entry.executor ||
      result.total !== entry.total ||
      !isDeepStrictEqual(result.checkpoint, entry.checkpoint)
    ) {
      throw new Error('Dreame submission has not been confirmed');
    }
    await this.#store.saveQueue(null, entry.id);
    this.#state.run = result;
    this.#state.label = result.state === 'ready' ? 'queued' : result.state;
  }
}
