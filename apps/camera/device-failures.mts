// The last failures of the cameras, for the health report. A failure also delays background reads of that camera.
import type { backgroundConnectionRecovery } from './connection-recovery.mts';
import type { CameraTarget } from './device-inventory.mts';
import { DeviceError } from './device-protocol.mts';

interface RecentError {
  code: string;
  at: string;
  operation?: string;
  camera?: string;
  model?: string;
  lens?: string;
  media?: object;
}

export type RememberError = ReturnType<typeof recentFailures>['rememberError'];

export function recentFailures(backgroundRecovery: Pick<ReturnType<typeof backgroundConnectionRecovery>, 'failed'>) {
  const recentErrors: RecentError[] = [];

  function rememberError(
    error: unknown,
    signal: AbortSignal,
    target: CameraTarget | null | undefined,
    operation: string,
    id?: string,
    media?: object,
  ) {
    const status = (error as { status?: number } | undefined)?.status ?? 502;
    if (signal.aborted || (status < 500 && !(operation === 'locate' && status === 409))) return;
    const code = error instanceof DeviceError ? error.message : 'cameraUnavailable';
    backgroundRecovery.failed(target, code, operation);
    recentErrors.push({
      code,
      at: new Date().toISOString(),
      ...(operation && { operation }),
      ...(id && { camera: id }),
      ...(target?.model && { model: target.model, lens: target.lens }),
      ...(media && { media }),
    });
    if (recentErrors.length > 12) recentErrors.shift();
  }

  return {
    rememberError,
    list: () => [...recentErrors],
    lastSignInFailure: () => recentErrors.findLast(error => error.code === 'profileSignIn')?.at ?? null,
  };
}
