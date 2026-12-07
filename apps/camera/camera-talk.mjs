import { DeviceError } from './device-protocol.mts';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const base64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const commands = { start: 'talkStart', frames: 'talkFrames', stop: 'talkStop' };
export const talkRequestLimit = 11000;

export function supportsTalk(target) {
  return target.talk === true && target.direct && target.lens === '0';
}

export function talkNeedsEchoFilter(target) {
  return target.model === 'mxiang.camera.moc006';
}

export async function talkCommand(session, id, value, signal) {
  const { action, view, lease, generation, packets } = value ?? {};
  if (!Object.hasOwn(commands, action) || typeof view !== 'string' || !uuid.test(view) ||
      typeof lease !== 'string' || !uuid.test(lease) ||
      !Number.isSafeInteger(generation) || generation < 1 ||
      Object.keys(value).some(key => !['action', 'view', 'lease', 'generation', 'packets'].includes(key))) {
    throw new DeviceError('invalidRequest', 400);
  }
  if (action === 'frames' ? !Array.isArray(packets) || packets.length < 1 || packets.length > 12 ||
    packets.some(packet => typeof packet !== 'string' || packet.length === 0 || packet.length > 856 ||
      !base64.test(packet) || Buffer.from(packet, 'base64').byteLength > 640) : packets !== undefined) {
    throw new DeviceError('invalidRequest', 400);
  }
  if (session?.id !== id || session.owner !== view || !session.talk || session.closing) {
    throw new DeviceError('sessionExpired', 410);
  }
  let turn = session.talkTurn;
  const newTurn = !turn || turn.generation < generation;
  if (newTurn) {
    if (action === 'frames') throw new DeviceError('sessionExpired', 410);
    if (turn && turn.state !== 'stopped') throw new DeviceError('cameraBusy', 409);
    turn = session.talkTurn = { lease, generation, state: 'opening' };
  } else if (turn.generation !== generation || turn.lease !== lease) {
    throw new DeviceError('sessionExpired', 410);
  }
  if (action === 'start') {
    // A stop can arrive first if the browser cancels an in-flight start.
    if (!newTurn) throw new DeviceError('sessionExpired', 410);
    try {
      const result = await session.command(commands.start, { talkLease: lease }, signal);
      if (turn.state !== 'opening') throw new DeviceError('sessionExpired', 410);
      turn.state = 'open';
      return result;
    } finally {
      if (turn.state === 'opening') turn.state = 'unconfirmed';
    }
  }
  if (action === 'stop') {
    if (turn.state === 'stopped') return turn.stop;
    if (turn.state === 'stopping') return turn.stop;
    turn.state = 'stopping';
    turn.stop = (async () => {
      try {
        const result = await session.command(commands.stop, { talkLease: lease }, signal);
        turn.state = 'stopped';
        return result;
      } finally {
        if (turn.state === 'stopping') turn.state = 'unconfirmed';
      }
    })();
    return turn.stop;
  }
  if (turn.state !== 'open') throw new DeviceError('sessionExpired', 410);
  if (turn.sending) throw new DeviceError('cameraBusy', 409);
  turn.sending = true;
  try {
    return await session.command(commands.frames, { talkLease: lease, talkFrames: packets }, signal);
  } finally {
    turn.sending = false;
  }
}
