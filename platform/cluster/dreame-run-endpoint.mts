// The coordinator's port to the local Dreame engine over its loopback API.
import { boundedJson, jsonObject } from './control-plane.mts';
import type { Link, Plan, planProgram, Run, Snapshot } from './dreame-run-protocol.mts';

export type ShortcutGuard = NonNullable<Run['shortcut']> & { stages: number };

export function dreameRunEndpoint(port: number, token: string, generation: string, device: string, floor: string) {
  const call = async (path: string, payload?: unknown, timeout = 5000) => {
    const reply = await fetch(`http://127.0.0.1:${port}/internal/dreame/${path}`, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: { 'x-homehub-replica': token, 'content-type': 'application/json' },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    });
    if (reply.status === 204) return null;
    if (reply.ok) return boundedJson(reply, 65536);
    await reply.body?.cancel();
    throw Object.assign(new Error(`Dreame coordinator endpoint returned ${reply.status}`), { status: reply.status });
  };
  return {
    generation,
    arm: () => call(`run-arm/${device}`, {}),
    disarm: () => call(`run-disarm/${device}`, {}),
    setExecutionAuthority: (local: boolean) => call(`run-authority/${device}`, { local }, 12000),
    plans: () => call(`replica/${device}/${floor}`),
    regularPlans: () => call(`pass-presets/${device}/${floor}`),
    identity: async (run: string) => jsonObject(await call(`run-identity/${device}/${run}`)).deviceProof,
    stage: (link: Link, value: Plan['plan'], previousMapSignature?: string) =>
      call(`run-stage/${device}/${floor}`, {
        link,
        plan: value,
        ...(previousMapSignature ? { previousMapSignature } : {}),
      }),
    commit: (link: Link, value: Plan['plan'], snapshotProof: string, sharedIntent = false) =>
      call(`run-commit/${device}/${floor}`, {
        link,
        plan: value,
        snapshotProof,
        ...(sharedIntent ? { sharedIntent } : {}),
      }),
    readiness: () => call(`run-readiness/${device}/${floor}`),
    async project(
      run: Run | null,
      regularPlansAvailable: boolean,
      regularPlansReady: boolean,
      mapHoldReady = false,
      shortcutReady = false,
      shortcut: ShortcutGuard | null = null,
      areaReady = false,
      program: ReturnType<typeof planProgram> = null,
    ) {
      const base =
        run && !['complete', 'cancelled'].includes(run.state)
          ? {
              id: run.runId,
              state: run.state,
              stage: run.stage,
              total: run.total,
              controlPaused: run.controlPaused,
              ...(run.backupStopVerified ? { stopVerified: true } : {}),
            }
          : null;
      const control =
        base && run?.controlIntentProtocol
          ? {
              ...base,
              durableControl: true,
              ...(run.controlIntent ? { controlIntent: run.controlIntent } : {}),
              ...(run.stopUnconfirmed ? { stopUnconfirmed: true } : {}),
            }
          : base;
      const startUnconfirmed =
        run?.state === 'review' && run.stageIntent && !run.stageWitness && !run.observedEnd && !run.pendingHistory;
      const stationPending = run?.stationCleaningEnd && !run.stationVerified;
      const active =
        control && (startUnconfirmed || stationPending)
          ? {
              ...control,
              ...(startUnconfirmed ? { startUnconfirmed: true } : {}),
              ...(stationPending ? { stationPending: true } : {}),
            }
          : control;
      if (active && run?.mapHold) {
        const mapHold =
          run.state === 'cancel_review'
            ? 'removing'
            : run.mapHeld
              ? 'held'
              : run.state === 'review'
                ? 'review'
                : 'applying';
        return call(
          `run-projection/${device}`,
          {
            run: {
              ...active,
              mapHold,
              ...(run.nativeHoldControl ? { nativeHoldControl: true, mapHeld: run.mapHeld } : {}),
            },
            regularPlansAvailable,
            regularPlansReady,
            mapHoldReady,
            ...(run.shortcut?.admitted != null && run.shortcut.stopped == null && run.state === 'cancel_review'
              ? { shortcutReview: true }
              : {}),
            ...(shortcut ? { shortcut } : {}),
          },
          1500,
        );
      }
      if (active && program) {
        // An engine from before the field refuses the document; the views below fit it.
        try {
          return await call(
            `run-projection/${device}`,
            {
              run: { ...active, program },
              regularPlansAvailable,
              regularPlansReady,
              ...(mapHoldReady ? { mapHoldReady } : {}),
              ...(shortcutReady ? { shortcutReady } : {}),
            },
            1500,
          );
        } catch (error) {
          if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 422) throw error;
        }
      }
      if (areaReady) {
        try {
          return await call(
            `run-projection/${device}`,
            {
              run: active,
              regularPlansAvailable,
              regularPlansReady,
              mapHoldReady,
              shortcutReady,
              regularAreaReady: true,
            },
            1500,
          );
        } catch (error) {
          if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 422) throw error;
        }
      }
      if (shortcutReady) {
        try {
          return await call(
            `run-projection/${device}`,
            { run: active, regularPlansAvailable, regularPlansReady, mapHoldReady, shortcutReady },
            1500,
          );
        } catch (error) {
          if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 422) throw error;
        }
      }
      if (mapHoldReady) {
        try {
          return await call(
            `run-projection/${device}`,
            { run: active, regularPlansAvailable, regularPlansReady, mapHoldReady },
            1500,
          );
        } catch (error) {
          if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 422) throw error;
        }
      }
      const project = (view: typeof active) =>
        call(`run-projection/${device}`, { run: view, regularPlansAvailable, regularPlansReady }, 1500);
      const views = new Set([active, control, base]);
      for (const view of views) {
        try {
          return await project(view);
        } catch (error) {
          if (view === base || !error || typeof error !== 'object' || !('status' in error) || error.status !== 422)
            throw error;
        }
      }
    },
    projectUnknown: () => call(`run-projection/${device}`, { unavailable: true }, 1500),
    pendingManual: () => call(`run-manual/${device}`),
    waitManual: () => call(`run-manual-wait/${device}`, undefined, 2800),
    completedManual: () => call(`run-manual-completion/${device}`),
    acknowledgeManual: (request: string) => call(`run-manual-completion/${device}`, { request }),
    decideManual: (
      request: string,
      expires: number | null,
      outcome: string | null = null,
      details?: { reason?: string; hold?: { snapshot: Record<string, unknown>; deviceProof: string } },
    ) => call(`run-manual/${device}`, { request, expires, outcome, ...details }),
    remoteControl: (input: {
      request: string;
      action: string;
      run: string;
      epoch: number;
      stage: number;
      expires: number;
      readOnly?: boolean;
    }) => call(`run-control/${device}/${floor}`, input, 23000),
    classify: (snapshot: Snapshot['snapshot']) => call(`run-classify/${device}/${floor}`, snapshot, 13000),
    cleanup: (
      snapshot: Snapshot['snapshot'],
      permit: string,
      expires: number,
      shortcut: ShortcutGuard | null = null,
      engine: string | null = null,
    ) =>
      call(
        `run-cleanup/${device}/${floor}`,
        { snapshot, permit, expires, ...(shortcut ? { shortcut, engine } : {}) },
        35000,
      ),
    reconcileClosed: (run: Run, deviceProof: string) =>
      call(
        `run-reconcile-closed/${device}/${floor}`,
        {
          run: run.runId,
          epoch: run.epoch,
          stage: run.stage,
          state: run.state,
          deviceProof,
        },
        26000,
      ),
    grant: (link: Link | null, expires = 0, intentProof?: string) =>
      call(`run-lease/${device}`, link && { link, expires, ...(intentProof ? { intentProof } : {}) }),
    receipt: () => call(`run-stage/${device}/${floor}`),
    // Why the engine did not start the newest stage it was asked for. Null when nothing was refused.
    refusal: () => call(`run-refusal/${device}`),
    verify: async (run: string, hash: string) =>
      jsonObject(await call(`run-proof/${device}/${run}/${hash}`, undefined, 13000)).verified === true,
    observeStage: (
      snapshot: Snapshot,
      selected: Plan,
      intent: Record<string, unknown>,
      witness: Record<string, unknown>,
    ) =>
      call(
        `run-observe-stage/${device}/${floor}`,
        { snapshot: snapshot.snapshot, snapshotProof: snapshot.digest, ...selected, intent, witness },
        29000,
      ),
    backupStop: (
      snapshot: Snapshot['snapshot'],
      selected: Plan,
      generation: string,
      authority: { permit: string; expires: number } | null,
    ) => call(`run-backup-stop/${device}/${floor}`, { snapshot, ...selected, generation, authority }, 28000),
  };
}
