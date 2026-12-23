import { isUuid, jsonObject } from './control-plane.mts';
import type { Context, Role } from './dreame-run-protocol.mts';
import type { RunState } from './dreame-run-state.mts';

/** Reads the ledger, the local engine and the available executors, and changes nothing. */
export async function runDiagnostics(state: RunState, role: Role | null, context: Context | null) {
  if (!context) return { role: role, state: 'connectionOrBindingUnavailable' };
  const device = context.access.scope.device;
  const ledger = async () => {
    const started = performance.now();
    const run = await state.rpc(context, { operation: 'read', event: 'native-hold-v1' });
    const readMs = Math.round(performance.now() - started);
    return run
      ? {
          state: 'active',
          readMs,
          run: {
            id: run.runId,
            state: run.state,
            version: run.version,
            stage: run.stage,
            total: run.total,
            owner: run.owner,
            candidate: run.candidate,
            recoveryPending: run.recovery !== null,
          },
        }
      : { state: 'idle', readMs };
  };
  const [cloud, engine, extended, hold] = await Promise.allSettled([
    ledger(),
    context.bridge.readiness(),
    context.api.dreameReadyExtendedExecutor(device),
    context.api.dreameMapHoldExecutor?.(device),
  ]);
  const local = engine.status === 'fulfilled' ? jsonObject(engine.value) : null;
  return {
    role: role,
    floor: context.access.scope.floor,
    ledger: cloud.status === 'fulfilled' ? cloud.value : { state: 'unavailable' },
    localEngine: local
      ? {
          ready: local.ready === true,
          reason: typeof local.reason === 'string' ? local.reason : null,
          mapHoldProtocol: local.mapHoldProtocol === 1,
          backupStopReady: local.backupStop === true,
        }
      : { ready: false, reason: 'bridgeUnavailable' },
    executors: {
      coordinated: extended.status === 'fulfilled' ? (isUuid(extended.value) ? 'ready' : 'waiting') : 'unavailable',
      mapHold:
        hold.status === 'fulfilled' && hold.value !== undefined
          ? isUuid(hold.value)
            ? 'ready'
            : 'waiting'
          : 'unavailable',
    },
  };
}
