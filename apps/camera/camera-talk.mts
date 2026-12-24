import { DeviceError } from './device-protocol.mts';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const base64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const commands = { start: 'talkStart', frames: 'talkFrames', stop: 'talkStop' } as const;

interface Receipt {
  accepted?: boolean;
  ended?: boolean;
  probe?: unknown;
}

interface Turn {
  lease: string;
  generation: number;
  state: 'opening' | 'open' | 'stopping' | 'stopped' | 'unconfirmed';
  probe: boolean;
  sending?: boolean;
  stop?: Promise<Receipt>;
}

export interface TalkSession {
  id: string;
  owner: string;
  tab?: string | null | undefined;
  talk?: boolean | undefined;
  talkPCMA?: boolean | undefined;
  talkTurn?: Turn;
  closing?: boolean;
  closed: Promise<unknown>;
  command: (operation: string, extra: object, signal: AbortSignal) => Promise<Receipt | null>;
}

interface TalkRequest {
  action: keyof typeof commands;
  view: string;
  lease: string;
  generation: number;
  packets: string[];
  probe: boolean;
  frameMs: number;
  codec: string;
}

function requireReceipt(result: Receipt | null) {
  if (result?.accepted !== true) throw new DeviceError('cameraUnavailable', 502);
  return result;
}
function withoutProbe(result: Receipt): Receipt {
  const { probe: _capture, ...receipt } = result;
  return receipt;
}
// The worker stops its speaker before it leaves the camera. The end of a viewing
// session therefore is the end of its call, not an unconfirmed stop.
const endedReceipt = (): Receipt => ({ accepted: true, ended: true });
export const talkRequestLimit = 11000;

export function talkActive(session: Pick<TalkSession, 'talkTurn'> | null | undefined) {
  return Boolean(session?.talkTurn && session.talkTurn.state !== 'stopped');
}

// Keep unrelated clients independent; a tab may not open a second camera
// until the previous speaker has completed its stop/recovery.
export function otherTalkActive(sessions: Iterable<TalkSession>, session: TalkSession | null | undefined) {
  return Boolean(
    session && [...sessions].some(other => other !== session && other.tab === session.tab && talkActive(other)),
  );
}

export function supportsTalk(target: { talk?: boolean; direct?: boolean; lens?: string }) {
  return target.talk === true && target.direct && target.lens === '0';
}

export async function talkCommand(
  session: TalkSession | null | undefined,
  id: string,
  value: object | null | undefined,
  signal: AbortSignal,
) {
  // The names are what a page should send. Nothing is used before the checks below pass.
  const request: Partial<TalkRequest> = value ?? {};
  const { action, view, lease, generation, packets, probe, frameMs, codec } = request;
  if (
    action === undefined ||
    !Object.hasOwn(commands, action) ||
    typeof view !== 'string' ||
    !uuid.test(view) ||
    typeof lease !== 'string' ||
    !uuid.test(lease) ||
    generation === undefined ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    Object.keys(request).some(
      key => !['action', 'view', 'lease', 'generation', 'packets', 'probe', 'frameMs', 'codec'].includes(key),
    ) ||
    (codec !== undefined && (action !== 'start' || codec !== 'pcma'))
  ) {
    throw new DeviceError('invalidRequest', 400);
  }
  if (
    action === 'frames'
      ? !Array.isArray(packets) ||
        packets.length < 1 ||
        packets.length > 12 ||
        packets.some(
          packet =>
            typeof packet !== 'string' ||
            packet.length === 0 ||
            packet.length > 856 ||
            !base64.test(packet) ||
            Buffer.from(packet, 'base64').byteLength > 640,
        )
      : packets !== undefined
  ) {
    throw new DeviceError('invalidRequest', 400);
  }
  // frameMs is a lab override. The standard packet duration comes from the camera profile.
  const invalidProbe =
    action === 'start'
      ? (probe !== undefined && probe !== true) ||
        (frameMs !== undefined && (probe !== true || ![20, 40].includes(frameMs)))
      : probe !== undefined || frameMs !== undefined;
  if (invalidProbe) {
    throw new DeviceError('invalidRequest', 400);
  }
  const current = session?.id === id && session.owner === view;
  if (action === 'stop' && (!current || session.closing)) {
    if (current) await session.closed;
    return endedReceipt();
  }
  if (!current || !session.talk || session.closing) {
    throw new DeviceError('sessionExpired', 410);
  }
  if (
    (action === 'start' && (codec === 'pcma') !== (session.talkPCMA === true)) ||
    (session.talkPCMA &&
      (frameMs === 20 ||
        (action === 'frames' &&
          (packets!.length > 6 || packets!.some(packet => Buffer.from(packet, 'base64').length !== 320)))))
  ) {
    throw new DeviceError('invalidRequest', 400);
  }
  let turn = session.talkTurn;
  const newTurn = !turn || turn.generation < generation;
  if (!turn || newTurn) {
    if (action === 'frames') throw new DeviceError('sessionExpired', 410);
    if (turn && turn.state !== 'stopped') throw new DeviceError('cameraBusy', 409);
    turn = session.talkTurn = { lease, generation, state: 'opening', probe: action === 'start' && probe === true };
  } else if (turn.generation !== generation || turn.lease !== lease) {
    throw new DeviceError('sessionExpired', 410);
  }
  if (action === 'start') {
    // A stop can arrive first if the browser cancels an in-flight start.
    if (!newTurn) throw new DeviceError('sessionExpired', 410);
    try {
      const result = requireReceipt(
        await session.command(
          commands.start,
          {
            talkLease: lease,
            ...(probe === true && { talkProbe: true, talkFrameMs: frameMs ?? (session.talkPCMA ? 40 : 20) }),
          },
          signal,
        ),
      );
      if (turn.state !== 'opening') throw new DeviceError('sessionExpired', 410);
      turn.state = 'open';
      return withoutProbe(result);
    } finally {
      if (turn.state === 'opening') turn.state = 'unconfirmed';
    }
  }
  if (action === 'stop') {
    if (turn.state === 'stopped') return turn.stop;
    if (turn.state === 'stopping') return turn.stop;
    turn.state = 'stopping';
    const firstStop = (async () => {
      try {
        const result = requireReceipt(await session.command(commands.stop, { talkLease: lease }, signal));
        turn.state = 'stopped';
        return turn.probe ? result : withoutProbe(result);
      } catch (error) {
        if (!session.closing) throw error;
        await session.closed;
        turn.state = 'stopped';
        return endedReceipt();
      } finally {
        if (turn.state === 'stopping') turn.state = 'unconfirmed';
      }
    })();
    // Concurrent retries share the command, but never the private audio.
    // Cache only the non-audio receipt, including while the command is pending.
    turn.stop = firstStop.then(withoutProbe);
    void turn.stop.catch(() => {});
    return firstStop;
  }
  if (turn.state !== 'open') throw new DeviceError('sessionExpired', 410);
  if (turn.sending) throw new DeviceError('cameraBusy', 409);
  turn.sending = true;
  try {
    return withoutProbe(
      requireReceipt(await session.command(commands.frames, { talkLease: lease, talkFrames: packets }, signal)),
    );
  } finally {
    turn.sending = false;
  }
}
