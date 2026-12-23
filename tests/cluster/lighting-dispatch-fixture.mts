import { isUuid } from '../../platform/cluster/control-plane.mts';
import type { ControlPlane } from '../../platform/cluster/control-plane.mts';
import { document } from '../../platform/cluster/definition-contract.mts';

export interface LightingPowerTarget {
  // Identity and connection must be checked before requesting a claim.
  vendorRef: string;
  // Consume the guard immediately before the only transport write, with no retry.
  setPower(power: boolean, consumeGuard: () => boolean): Promise<boolean | null>;
}

function utcMicros(value: unknown) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?Z$/.exec(value);
  return match && Number.isFinite(Date.parse(value)) ? match[1] + '.' + (match[2] ?? '').padEnd(6, '0') : null;
}

export async function dispatchLightingPower(
  api: ControlPlane,
  nodeId: string,
  deviceId: string,
  target: LightingPowerTarget,
  plan: Parameters<ControlPlane['lightingPowerClaim']>[2],
) {
  const due = utcMicros(plan.occurrenceUtc);
  if (!isUuid(nodeId) || !isUuid(deviceId) || !due || !/^0x[a-f0-9]{1,32}$/.test(target.vendorRef)) {
    throw new Error('Invalid lighting dispatch identity');
  }
  const response = await api.lightingPowerClaim(nodeId, deviceId, plan);
  if (response === null) return 'notClaimed';
  const { id, token, vendorRef, power, occurrenceUtc } = document(response, [
    'id',
    'token',
    'vendorRef',
    'power',
    'occurrenceUtc',
  ]);
  if (
    !isUuid(id) ||
    !isUuid(token) ||
    vendorRef !== target.vendorRef ||
    power !== plan.power ||
    utcMicros(occurrenceUtc) !== due
  ) {
    throw new Error('Invalid lighting dispatch claim');
  }
  const claim = { id, token };
  const monoStart = performance.now();
  const wallStart = Date.now();
  let begin;
  try {
    begin = await api.lightingPowerBegin(nodeId, claim);
  } catch {
    return 'uncertain';
  } // The database may have committed. Do not send or retry.
  if (begin === null) return 'notAuthorized';
  const { budgetMs } = document(begin, ['budgetMs']);
  if (typeof budgetMs !== 'number' || !Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > 1000) {
    throw new Error('Invalid lighting dispatch budget');
  }
  let sent = false;
  const consumeGuard = () => {
    const wall = Date.now() - wallStart;
    if (sent || wall < 0 || wall >= budgetMs || performance.now() - monoStart >= budgetMs) return false;
    sent = true;
    return true;
  };
  let observed: boolean | null = null;
  try {
    const result = await target.setPower(power, consumeGuard);
    if (sent && typeof result === 'boolean') observed = result;
  } catch {
    /* The write may have reached the device. Only readback can verify it. */
  }
  try {
    const result = await api.lightingPowerFinish(nodeId, claim, observed);
    return result === 'verified' && observed === power ? 'verified' : 'uncertain';
  } catch {
    return 'uncertain';
  }
}
