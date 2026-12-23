import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { isUuid } from './control-plane.mts';
import type { ControlPlane } from './control-plane.mts';
import { document } from './definition-contract.mts';
import { dreameEnvelope } from './dreame-sync.mts';

export type LanTransition = {
  runId?: string;
  operation: 'read' | 'prepare' | 'claim' | 'renew' | 'begin' | 'settle' | 'release' | 'cancel' | 'recover';
  epoch?: number;
  version?: number;
  total?: number;
  checkpoint?: ReturnType<typeof dreameEnvelope>;
  permit?: string;
  evidence?: string;
};
export type LanApi = Pick<ControlPlane, 'dreameLanRun'>;

const integer = (value: unknown, minimum: number, maximum = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum;

export function decodeDreameRun(input: unknown) {
  if (input === null) return null;
  const { runId, owner, epoch, version, leaseUntil, state, stage, total, checkpoint, permit } = document(input, [
    'runId',
    'owner',
    'epoch',
    'version',
    'leaseUntil',
    'state',
    'stage',
    'total',
    'checkpoint',
    'permit',
  ]);
  if (
    !isUuid(runId) ||
    !isUuid(owner) ||
    !integer(epoch, 1) ||
    !integer(version, epoch) ||
    typeof leaseUntil !== 'string' ||
    !Number.isFinite(Date.parse(leaseUntil)) ||
    (state !== 'ready' &&
      state !== 'dispatching' &&
      state !== 'review' &&
      state !== 'cancel_review' &&
      state !== 'complete' &&
      state !== 'cancelled') ||
    !integer(total, 1, 8) ||
    !integer(stage, 0, total) ||
    (state === 'complete') !== (stage === total) ||
    (permit !== null && (!isUuid(permit) || state !== 'dispatching'))
  )
    throw new Error('Invalid Dreame LAN run');
  dreameEnvelope(checkpoint);
  return { runId, owner, epoch, version, leaseUntil, state, stage, total, permit };
}

export type DreameRun = NonNullable<ReturnType<typeof decodeDreameRun>>;
export function dreameRunFence({ runId, epoch, version }: DreameRun) {
  return { runId, epoch, version };
}

function syntheticCheckpoint(runId: string) {
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify({ simulation: true, runId })), cipher.final()]);
    return dreameEnvelope({
      v: 1,
      keyId: createHash('sha256').update(key).digest('base64url'),
      nonce: nonce.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'),
      ciphertext: ciphertext.toString('base64url'),
    });
  } finally {
    key.fill(0);
  }
}

// The LAN pilot exercises the real coordinator contract on approved shadow
// installations. Its only adapter is synthetic and has no Dreame credentials.
export async function simulateDreameHandoff(api: LanApi, device: string, operation?: string, total?: string) {
  if (operation === 'prepare') {
    if (!total || !/^[1-8]$/.test(total)) throw new Error('Select 1 to 8 simulated stages');
    const runId = randomUUID();
    const ready = decodeDreameRun(
      await api.dreameLanRun(device, {
        operation,
        runId,
        total: Number(total),
        checkpoint: syntheticCheckpoint(runId),
      }),
    );
    return { simulation: true, run: ready };
  }
  if (
    total !== undefined ||
    !operation ||
    !['status', 'claim', 'release', 'step', 'lose-ack', 'cancel', 'renew'].includes(operation)
  ) {
    throw new Error('Unknown Dreame LAN simulation operation');
  }
  const current = decodeDreameRun(await api.dreameLanRun(device, { operation: 'read' }));
  if (operation === 'status') return { simulation: true, run: current };
  if (!current) throw new Error('No active simulated run');
  const fence = dreameRunFence(current);
  if (operation === 'claim' || operation === 'release' || operation === 'cancel' || operation === 'renew') {
    return { simulation: true, run: decodeDreameRun(await api.dreameLanRun(device, { ...fence, operation })) };
  }
  return { simulation: true, run: await simulateDreameStage(api, device, current, operation !== 'lose-ack') };
}

export async function simulateDreameStage(api: LanApi, device: string, current: DreameRun, settle = true) {
  // The read path never authorizes dispatch; cancelled or uncertain stages
  // require reconciliation, even if a stale caller attempts to step again.
  if (current.state !== 'ready' || current.permit !== null) throw new Error('Dreame LAN stage is not ready');
  const started = performance.now();
  const fence = dreameRunFence(current);
  const prepared = decodeDreameRun(await api.dreameLanRun(device, { ...fence, operation: 'begin' }));
  if (
    !prepared?.permit ||
    prepared.state !== 'dispatching' ||
    prepared.total !== current.total ||
    prepared.runId !== current.runId ||
    prepared.epoch !== current.epoch ||
    prepared.owner !== current.owner ||
    prepared.stage !== current.stage ||
    prepared.version !== current.version + 1 ||
    performance.now() - started > 2000
  ) {
    throw new Error('No fresh Dreame stage permit; read current run');
  }
  if (!settle) return { ...prepared, permit: null };
  const evidence = createHash('sha256')
    .update(JSON.stringify(['synthetic Dreame receipt', prepared.runId, prepared.stage]))
    .digest('hex');
  const result = decodeDreameRun(
    await api.dreameLanRun(device, {
      ...fence,
      version: prepared.version,
      operation: 'settle',
      permit: prepared.permit,
      evidence,
    }),
  );
  if (
    !result ||
    result.runId !== current.runId ||
    result.owner !== current.owner ||
    result.stage !== current.stage + 1 ||
    result.epoch !== current.epoch ||
    result.version !== prepared.version + 1 ||
    result.total !== current.total ||
    result.state !== (result.stage === result.total ? 'complete' : 'ready') ||
    result.permit !== null
  ) {
    throw new Error('Dreame simulated stage result was not confirmed');
  }
  return result;
}
