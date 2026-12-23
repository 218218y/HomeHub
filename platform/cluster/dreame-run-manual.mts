// Admission of commands that a person sent from a dashboard or from the robot's
// own controls. It decides whether the engine may deliver one command; it never
// starts or advances a coordinated stage.
import { isUuid, jsonObject } from './control-plane.mts';
import type { Context } from './dreame-run-protocol.mts';
import { dreameEnvelope } from './dreame-sync.mts';

type SubmitPlan = (context: Context, request: string, floor: unknown, draft: unknown) => Promise<string | null>;

export class ManualAdmission {
  #closed: () => boolean;
  #submitPlan: SubmitPlan;
  #waiting: string | null = null;
  #admissionRetryAt = 0;
  #admissionTimes: number[] = [];
  #completionRetryAt = 0;

  constructor(closed: () => boolean, submitPlan: SubmitPlan) {
    this.#closed = closed;
    this.#submitPlan = submitPlan;
  }

  times() {
    return this.#admissionTimes.toSorted((a, b) => a - b);
  }

  async authorize(context: Context) {
    const device = context.access.scope.device;
    if (performance.now() >= this.#completionRetryAt) {
      try {
        const completed = await context.bridge.completedManual?.();
        if (completed != null && !this.#closed()) {
          const { request, shortcutNotDispatched, shortcutStopVerified } = jsonObject(completed);
          if (isUuid(request)) {
            if (shortcutNotDispatched === true)
              await context.api.dreameHistoryRun(device, { operation: 'shortcut_not_dispatched', permit: request });
            if (shortcutStopVerified === true)
              await context.api.dreameHistoryRun(device, { operation: 'shortcut_stop_verified', permit: request });
            await context.api.dreameFinishManualControl(device, request);
            await context.bridge.acknowledgeManual(request);
          }
        }
      } catch {
        // Older engines or schemas let their short permits expire normally.
        this.#completionRetryAt = performance.now() + 5000;
      }
    }
    const pending = await context.bridge.pendingManual();
    if (pending === null || this.#closed()) {
      this.#waiting = null;
      return;
    }
    const { request, action, floor, plan: draft, run, command, remainingMs } = jsonObject(pending);
    if (!isUuid(request)) return;
    if (action === 'submit') {
      const outcome = await this.#submitPlan(context, request, floor, draft).catch(() => null);
      await context.bridge.decideManual(request, null, outcome);
      return;
    }
    if (
      action === 'coordinatedPause' ||
      action === 'coordinatedResume' ||
      action === 'coordinatedStop' ||
      action === 'removeMapHold' ||
      action === 'finishMapHold'
    ) {
      if (!isUuid(run)) return;
      const desired =
        action === 'coordinatedPause'
          ? 'pause'
          : action === 'coordinatedResume'
            ? 'resume'
            : action === 'removeMapHold' || action === 'finishMapHold'
              ? 'remove_hold'
              : 'stop';
      const state = await context.api.dreameControlIntent(device, run, 'enqueue', request, desired);
      await context.bridge.decideManual(
        request,
        null,
        state === 'verified' || state === 'accepted' || state === 'runChanged' ? state : null,
      );
      return;
    }
    if (typeof command === 'string' && context.api.dreameAdmitManual && performance.now() >= this.#admissionRetryAt) {
      if (await this.#admitNative(context, request, command, typeof remainingMs === 'number' ? remainingMs : undefined))
        return;
    }
    if ((action === 'pause' || action === 'resume' || action === 'stop') && this.#waiting !== request) {
      const state = await context.api.dreameRunningControl(device, 'enqueue', request, action);
      if (action === 'stop' && (state === 'queued' || state === 'claimed')) {
        await context.bridge.decideManual(request, null, 'accepted');
        return;
      }
      if (state === 'queued' || state === 'claimed') return;
      if (state !== 'idle') {
        const outcome =
          state === 'verified' || state === 'runChanged'
            ? state
            : state === 'unknown'
              ? action === 'stop'
                ? 'stopUnconfirmed'
                : 'unknown'
              : null;
        await context.bridge.decideManual(request, null, outcome);
        return;
      }
    }
    this.#waiting = request;
    let expires: number | null = null;
    const started = performance.now();
    const receipt = await context.api.dreameClaimManualControl(device, request);
    if (receipt === null && !this.#closed()) {
      // A live permit is contention, not a rejection. Keep the same request
      // ID and respect its engine-side deadline. A new run must not receive
      // a control that was submitted against idle/manual work.
      if ((await context.api.dreameActiveRun(device)) === null) return;
    }
    if (receipt !== null && !this.#closed()) {
      const row = jsonObject(receipt);
      if (row.request === request && typeof row.expiresAt === 'string' && typeof row.serverNow === 'string') {
        const remaining = Math.floor(
          Date.parse(row.expiresAt) - Date.parse(row.serverNow) - (performance.now() - started) - 1000,
        );
        if (remaining >= 1500) expires = Date.now() + Math.min(18000, remaining);
      }
    }
    await context.bridge.decideManual(request, expires);
    this.#waiting = null;
  }

  async #admitNative(context: Context, request: string, command: string, remainingMs?: number) {
    const device = context.access.scope.device;
    const started = performance.now();
    let granted = false;
    let admissionReceived = false;
    let guardedShortcut = false;
    const releaseUndelivered = async () => {
      if (guardedShortcut)
        await context.api.dreameHistoryRun(device, { operation: 'shortcut_not_dispatched', permit: request });
      await context.api.dreameFinishManualControl(device, request);
    };
    try {
      const row = jsonObject(await context.api.dreameAdmitManual!(device, request, command));
      admissionReceived = true;
      const elapsed = performance.now() - started;
      if (row.reason === 'admissionBusy') {
        if (remainingMs !== undefined && remainingMs - elapsed < 950)
          await context.bridge.decideManual(request, null, null, { reason: 'admissionBusy' });
        return true; // Wait within the engine's original deadline.
      }
      if (
        typeof row.reason === 'string' &&
        ['activeRunConflict', 'mapRestorePending', 'mapHoldConflict', 'requestExpired'].includes(row.reason)
      ) {
        await context.bridge.decideManual(request, null, null, { reason: row.reason });
        return true;
      }
      if (row.request !== request || typeof row.expiresAt !== 'string' || typeof row.serverNow !== 'string')
        throw new Error('Invalid Dreame dispatch authority');
      granted = true;
      // Until the plan is opened, a hold may have been made for this very start.
      guardedShortcut = command === 'startNativeShortcut' && row.hold != null;
      const remaining = Math.floor(Date.parse(row.expiresAt) - Date.parse(row.serverNow) - elapsed - 1000);
      if (!Number.isFinite(remaining) || remaining < 1500) {
        await releaseUndelivered();
        await context.bridge.decideManual(request, null, null, { reason: 'requestExpired' });
        return true;
      }
      let hold:
        | {
            snapshot: Record<string, unknown>;
            deviceProof: string;
            release?: true;
            native?: import('./dreame-run-protocol.mts').ShortcutIntent;
          }
        | undefined;
      if (row.hold != null) {
        const { run, recovery, checkpoint } = jsonObject(row.hold);
        if (!isUuid(run)) throw new Error('Invalid Dreame map hold');
        const plan = context.access.open(run, dreameEnvelope(checkpoint));
        const proof = context.access.openRecovery(run, 0, dreameEnvelope(recovery));
        if (plan.plan.format !== 4 || proof.snapshot.mapOnly !== true || proof.snapshot.plan !== plan.plan.shortcut.id)
          throw new Error('Dreame map hold proof changed');
        // A zone the person added on its own is not this shortcut's to end.
        guardedShortcut &&= plan.plan.native !== undefined;
        // Sent only when true, so an engine that predates it still understands the proof.
        hold = {
          snapshot: proof.snapshot,
          deviceProof: plan.deviceProof,
          ...(plan.plan.release === true ? { release: true } : {}),
          ...(plan.plan.native ? { native: plan.plan.native } : {}),
        };
      }
      // A lost engine reply is uncertain. Do not release the cloud permit
      // unless the engine explicitly rejected delivery.
      granted = false;
      const delivered = await context.bridge.decideManual(
        request,
        Date.now() + Math.min(18000, remaining),
        null,
        hold ? { hold } : undefined,
      );
      if (delivered && jsonObject(delivered).delivered === false) await releaseUndelivered();
      else {
        this.#admissionTimes.push(Math.round(elapsed));
        if (this.#admissionTimes.length > 128) this.#admissionTimes.shift();
      }
    } catch (error) {
      if (
        !admissionReceived &&
        typeof error === 'object' &&
        error !== null &&
        'status' in error &&
        error.status === 404
      ) {
        this.#admissionRetryAt = performance.now() + 30_000;
        return false;
      }
      if (granted) await releaseUndelivered().catch(() => {});
      await context.bridge
        .decideManual(request, null, null, { reason: granted ? 'mapHoldConflict' : 'coordinationUnknown' })
        .catch(() => {});
    }
    return true;
  }
}
