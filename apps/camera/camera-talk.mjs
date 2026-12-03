import { DeviceError } from './device-protocol.mts';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const base64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const commands = { start: 'talkStart', frames: 'talkFrames', stop: 'talkStop' };

export function talkTrial(id, target, selection = process.env.CAMERA_TALK_TRIAL) {
  return id === selection && target.model === 'mxiang.camera.moc006' && target.direct && target.lens === '0';
}

export async function talkCommand(session, id, value, signal) {
  const { action, view, lease, packets } = value ?? {};
  if (!Object.hasOwn(commands, action) || typeof view !== 'string' || !uuid.test(view) ||
      typeof lease !== 'string' || !uuid.test(lease) ||
      Object.keys(value).some(key => !['action', 'view', 'lease', 'packets'].includes(key))) {
    throw new DeviceError('invalidRequest', 400);
  }
  if (action === 'frames' ? !Array.isArray(packets) || packets.length < 1 || packets.length > 4 ||
    packets.some(packet => typeof packet !== 'string' || packet.length === 0 || packet.length > 856 ||
      !base64.test(packet) || Buffer.from(packet, 'base64').byteLength > 640) : packets !== undefined) {
    throw new DeviceError('invalidRequest', 400);
  }
  if (session?.id !== id || session.owner !== view || !session.talk || session.closing) {
    throw new DeviceError('sessionExpired', 410);
  }
  if (action === 'frames' && session.talkFramePending) throw new DeviceError('cameraBusy', 409);
  if (action === 'frames') session.talkFramePending = true;
  try {
    return await session.command(commands[action], { talkLease: lease, ...(packets && { talkFrames: packets }) }, signal);
  } finally {
    if (action === 'frames') session.talkFramePending = false;
  }
}
