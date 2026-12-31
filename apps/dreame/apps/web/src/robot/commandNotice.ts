import type { Command, Receipt, ReceiptRecord } from '../../../../packages/api-contracts/index.ts';
import type { TextKey } from '../../../../packages/i18n';
import type { ApiError } from '../api.ts';

export const isStop = (data: Command) => data.kind === 'stop' || data.kind === 'coordinatedStop';

/** What the person reads after the service answered a command. */
export function receiptNotice(
  data: Command,
  status: Receipt['status'],
  run: { mapHold: boolean; localExecution: boolean },
): TextKey {
  const stop = isStop(data);
  if (status === 'unknown') return stop ? 'stopUnconfirmed' : 'unknownReceipt';
  if (status === 'submitted') {
    if (data.kind === 'coordinatedShortcut' && data.mapOnly) return 'mapHoldApplying';
    if (data.kind === 'coordinatedClean' || data.kind === 'coordinatedShortcut')
      return run.localExecution ? 'localExecutionQueued' : 'coordinatedQueued';
  }
  if (status === 'accepted') {
    if (data.kind === 'removeMapHold' || (data.kind === 'coordinatedStop' && run.mapHold)) return 'mapHoldRemoving';
    if (data.kind === 'coordinatedPause' || data.kind === 'coordinatedResume') return 'coordinatedControlAccepted';
    if (stop) return 'coordinatedStopAccepted';
    if (data.kind === 'editMap') return 'editAccepted';
  }
  if (status === 'verified') {
    if (data.kind === 'coordinatedPause' || data.kind === 'coordinatedResume') return 'coordinatedControlConfirmed';
    if (data.kind === 'startNativeShortcut') return 'nativeStartObserved';
    if (data.kind === 'editMap') return 'editSaved';
  }
  return status;
}

/** The outcome could not be settled: no answer, or a refusal without proof that nothing was sent. */
export function unsettledNotice(data: Command, prior: ReceiptRecord | undefined): TextKey {
  if (prior?.status === 'rejected') return 'commandError';
  if (prior?.status === 'notDispatched') return 'notDispatched';
  return isStop(data) ? 'stopUnconfirmed' : 'unknownReceipt';
}

/** The service refused and nothing reached the robot. */
export function refusalNotice(data: Command, refusal: Pick<ApiError, 'status' | 'message'>): TextKey {
  if (
    [403, 408, 409, 423, 429].includes(refusal.status) ||
    ['coordinationUnknown', 'nativeStartCheckFailed', 'nativeShortcutNotReady'].includes(refusal.message)
  )
    return refusal.message as TextKey;
  if (data.kind === 'zone') return 'zoneRejected';
  if (data.kind === 'wetness') return 'wetnessRejected';
  if (data.kind === 'resume') return 'resumeRejected';
  if (data.kind !== 'editMap') return 'commandError';
  if (data.edit.kind === 'furniture') return 'furnitureRejected';
  if (data.edit.kind === 'splitRoom') return 'splitRoomRejected';
  return data.edit.kind === 'mergeRooms' ? 'mergeRoomsRejected' : 'editError';
}
