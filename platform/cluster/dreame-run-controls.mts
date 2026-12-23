// Controls that reach a stage another computer asked for: Pause and Resume for the
// computer running it, and the backup Stop for a run that was cancelled.
import { isUuid, jsonObject } from './control-plane.mts';
import { dreameRunFence } from './dreame-lan.mts';
import type { Context, Plan, Run } from './dreame-run-protocol.mts';

export class RunControls {
  #closed: () => boolean;
  #readback: { key: string; until: number } | null = null;
  #backupProbeAfter = 0;

  constructor(closed: () => boolean) {
    this.#closed = closed;
  }

  async deliver(context: Context, active: Run) {
    if (active.mapHold) return;
    const device = context.access.scope.device;
    const started = performance.now();
    const durable = active.controlIntentProtocol && active.controlIntent !== null;
    const readback = durable && active.controlIntent?.status === 'unknown';
    if (durable && !readback && active.controlIntent?.status !== 'pending') return;
    if (readback) {
      const key = `${active.runId}:${active.controlIntent!.revision}`;
      if (this.#readback?.key === key && performance.now() < this.#readback.until) return;
      this.#readback = { key, until: performance.now() + 5000 };
    }
    const receipt = durable
      ? await context.api.dreameControlIntent(device, active.runId, readback ? 'readback' : 'take')
      : await context.api.dreameRunningControl(device, 'take');
    if (receipt === null || this.#closed()) return;
    const { request, action, run, epoch, stage, expiresAt, serverNow } = jsonObject(receipt);
    if (
      !isUuid(request) ||
      !isUuid(run) ||
      (action !== 'pause' && action !== 'resume') ||
      typeof epoch !== 'number' ||
      typeof stage !== 'number' ||
      typeof expiresAt !== 'string' ||
      typeof serverNow !== 'string'
    )
      return;
    const budget = Math.floor(Date.parse(expiresAt) - Date.parse(serverNow) - (performance.now() - started) - 500);
    if (!Number.isFinite(budget) || budget < 1500) return;
    let outcome = 'unknown';
    try {
      const result = jsonObject(
        await context.bridge.remoteControl({
          request,
          action,
          run,
          epoch,
          stage,
          expires: Date.now() + budget,
          ...(readback ? { readOnly: true } : {}),
        }),
      );
      if (result.status === 'verified') outcome = 'verified';
    } catch {
      // A failed response cannot justify sending another pause or resume.
    }
    if (readback) {
      if (outcome === 'verified')
        await context.api.dreameControlIntent(device, active.runId, 'confirm_readback', request, action);
    } else if (durable) await context.api.dreameControlIntent(device, active.runId, 'finish', request, outcome);
    else await context.api.dreameRunningControl(device, 'finish', request, outcome);
  }

  async stopCancelledStage(context: Context, run: Run, selected: Plan) {
    if (!run.recovery || run.backupStopVerified || this.#closed() || performance.now() < this.#backupProbeAfter) return;
    this.#backupProbeAfter = performance.now() + 2500;
    const status = jsonObject(await context.bridge.readiness());
    if (status.stopDispatch !== 2 || !isUuid(status.engine)) return;
    const generation = status.engine;
    const device = context.access.scope.device;
    const fence = dreameRunFence(run);
    const recovery = context.access.openRecovery(run.runId, run.stage, run.recovery);
    const observed = jsonObject(await context.bridge.backupStop(recovery.snapshot, selected, generation, null));
    if (this.#closed()) return;
    if (observed.state === 'idle') {
      await context.api.dreameStopDispatch(device, fence, generation, 'observe_idle');
      return;
    }
    if (observed.state !== 'eligible') return;
    const reservation = await context.api.dreameStopDispatch(device, fence, generation, 'reserve');
    if (reservation === null || this.#closed()) return;
    const { permit, stage } = jsonObject(reservation);
    if (!isUuid(permit) || stage !== run.stage) return;
    const started = performance.now();
    const raw = await context.api.dreameStopDispatch(device, fence, generation, 'commit', permit).catch(() => {
      // Only recover a database acknowledgement here. The physical bridge
      // must never be retried on an uncertain response below.
      if (this.#closed()) return null;
      return context.api.dreameStopDispatch(device, fence, generation, 'commit_status', permit).catch(() => null);
    });
    if (raw === null) return;
    const { permit: committed, stage: committedStage, expiresAt, serverNow } = jsonObject(raw);
    if (
      committed !== permit ||
      committedStage !== stage ||
      typeof expiresAt !== 'string' ||
      typeof serverNow !== 'string'
    )
      return;
    const budget = Math.floor(Date.parse(expiresAt) - Date.parse(serverNow) - (performance.now() - started) - 1000);
    if (budget < 1500 || budget > 24000 || !Number.isFinite(budget) || this.#closed()) return;
    const result = jsonObject(
      await context.bridge.backupStop(recovery.snapshot, selected, generation, {
        permit,
        expires: Date.now() + budget,
      }),
    );
    if (result.state === 'verified' || result.state === 'idle')
      await context.api.dreameStopDispatch(device, fence, generation, 'finish', permit);
    else if (result.state === 'targetUnconfirmed')
      await context.api.dreameStopDispatch(device, fence, generation, 'release_unsent', permit);
  }
}
