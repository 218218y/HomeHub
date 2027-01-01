import { cameraLayoutId, decodeInventory } from '../camera-inventory.js';

const cameraId = /^[a-f0-9]{24}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const directions = ['up', 'left', 'right', 'down'] as const;
export type CameraDirection = (typeof directions)[number];
export type CameraStream = {
  mode: 'go2rtc' | 'xiaomi';
  tab: string;
  owner?: string;
  dual?: true;
  quality?: 'low' | 'high';
};
export type CameraShortcut = {
  id: string;
  layoutId: string;
  name: string;
  go2rtc: boolean;
  direct: boolean;
  group: string | undefined;
  revision: string | undefined;
  addressStatus: 'unknown' | 'recovering' | 'ready' | undefined;
  poweredOff: boolean;
  freshness: 'current' | 'stale' | 'unavailable';
  power: 'pending' | 'off' | 'allowed';
  powerControl: boolean;
  move: boolean;
  shared: boolean;
  qualities: boolean;
  recordings: boolean;
  talk: boolean;
  talkPCMA?: true;
  liveRecording: boolean;
  go2rtcRecording: boolean;
  archiveRecording: boolean;
  eventMetadata: boolean;
  catalogWarmup: boolean;
};

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = (): never => {
  throw new Error('Invalid Camera shortcut data');
};
export const cameraShortcutIdentity = cameraLayoutId;
const isUuid = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);

export function cameraInventoryPath(layoutId: string) {
  if (!cameraShortcutIdentity(layoutId)) return invalid();
  return '/api/cameras?homeShortcut=' + layoutId;
}

const flags = [
  'go2rtc',
  'direct',
  'move',
  'shared',
  'qualities',
  'recordings',
  'talk',
  'liveRecording',
  'go2rtcRecording',
  'archiveRecording',
  'eventMetadata',
  'catalogWarmup',
] as const;

export function projectCameraShortcut(layoutId: string, payload: unknown): CameraShortcut | null {
  if (!cameraShortcutIdentity(layoutId)) return invalid();
  const inventory = decodeInventory(payload);
  const row = inventory.cameras.find(candidate => candidate.layoutId === layoutId);
  if (!row) return null;
  const features = row.features;
  const group = features?.group;
  const related = group ? inventory.cameras.filter(camera => camera.features?.group === group) : [row];
  const power = related.some(camera => camera.features?.powerPending === true)
    ? 'pending'
    : related.some(camera => camera.features?.poweredOff === true)
      ? 'off'
      : 'allowed';
  const states = row.membership?.map(source => inventory.sources?.[source]);
  const freshness = states?.every(state => state === 'stale' || state === 'unavailable')
    ? states.includes('stale')
      ? 'stale'
      : 'unavailable'
    : 'current';
  const go2rtc =
    inventory.go2rtcAvailable && row.go2rtcAvailable === true && (!row.membership || row.membership.includes('go2rtc'));
  const direct = features?.direct === true;
  return {
    id: row.id,
    layoutId,
    name: row.alias || row.name.replaceAll('_', ' '),
    group,
    revision: inventory.revision,
    addressStatus: features?.addressStatus,
    freshness,
    power,
    poweredOff: power !== 'allowed',
    powerControl: !!group && direct && features?.power === true,
    go2rtc,
    direct,
    move: direct && features?.move === true,
    shared: direct && features?.sharedLive === true,
    qualities: direct && features?.liveQuality === true,
    recordings: features?.recordings === true,
    talk: direct && features?.talk === true,
    ...(direct && features?.talk === true && features.talkPCMA === true && { talkPCMA: true }),
    liveRecording: direct && features?.liveRecording === true,
    go2rtcRecording: go2rtc && features?.go2rtcRecording === true,
    archiveRecording: features?.archiveRecording === true,
    eventMetadata: features?.eventMetadata === true,
    catalogWarmup: features?.catalogWarmup === true,
  };
}

export function decodeCameraShortcut(layoutId: string, input: unknown): CameraShortcut | null {
  if (!object(input) || !cameraShortcutIdentity(layoutId)) return invalid();
  const row = input.camera;
  if (row === null) return null;
  if (
    !object(row) ||
    row.layoutId !== layoutId ||
    typeof row.id !== 'string' ||
    !cameraId.test(row.id) ||
    typeof row.name !== 'string' ||
    !row.name ||
    /[\0\r\n]/.test(row.name) ||
    (row.group !== undefined &&
      (typeof row.group !== 'string' ||
        !row.group ||
        row.group.length > 128 ||
        /[\u0000-\u001f\u007f]/.test(row.group))) ||
    (row.revision !== undefined && (typeof row.revision !== 'string' || !cameraId.test(row.revision))) ||
    (row.addressStatus !== undefined &&
      row.addressStatus !== 'unknown' &&
      row.addressStatus !== 'recovering' &&
      row.addressStatus !== 'ready') ||
    (row.freshness !== 'current' && row.freshness !== 'stale' && row.freshness !== 'unavailable') ||
    (row.power !== 'pending' && row.power !== 'off' && row.power !== 'allowed') ||
    !flags.every(key => typeof row[key] === 'boolean') ||
    (row.powerControl !== undefined && typeof row.powerControl !== 'boolean') ||
    (row.powerControl === true && (!row.group || row.direct !== true)) ||
    (row.talkPCMA !== undefined && (row.talkPCMA !== true || row.talk !== true)) ||
    (row.direct !== true && (row.move || row.shared || row.qualities || row.talk || row.liveRecording)) ||
    (row.go2rtc !== true && row.go2rtcRecording)
  )
    return invalid();
  const { id, name, group, revision, addressStatus, freshness, power } = row;
  return {
    id,
    layoutId,
    name,
    group,
    revision,
    addressStatus,
    freshness,
    power,
    poweredOff: power !== 'allowed',
    powerControl: row.powerControl === true,
    go2rtc: row.go2rtc === true,
    direct: row.direct === true,
    move: row.move === true,
    shared: row.shared === true,
    qualities: row.qualities === true,
    recordings: row.recordings === true,
    talk: row.talk === true,
    ...(row.talkPCMA === true && { talkPCMA: true }),
    liveRecording: row.liveRecording === true,
    go2rtcRecording: row.go2rtcRecording === true,
    archiveRecording: row.archiveRecording === true,
    eventMetadata: row.eventMetadata === true,
    catalogWarmup: row.catalogWarmup === true,
  };
}

export function cameraStreamOptions(query: URLSearchParams): { id: string; stream: CameraStream } {
  if (
    [...query.keys()].some(
      key => !['camera', 'mode', 'tab', 'view', 'dual', 'quality'].includes(key) || query.getAll(key).length !== 1,
    )
  )
    return invalid();
  const id = query.get('camera');
  const mode = query.get('mode'),
    tab = query.get('tab'),
    owner = query.get('view'),
    dual = query.get('dual'),
    quality = query.get('quality');
  if (!id || !cameraId.test(id) || !isUuid(tab)) return invalid();
  if (mode === 'go2rtc' && (owner === null || isUuid(owner)) && dual === null && quality === null) {
    return { id, stream: { mode, tab, ...(owner && { owner }) } };
  }
  if (
    mode !== 'xiaomi' ||
    !isUuid(owner) ||
    (dual !== null && dual !== '1') ||
    (quality !== null && quality !== 'low' && quality !== 'high')
  )
    return invalid();
  return { id, stream: { mode, tab, owner, ...(dual === '1' && { dual: true }), ...(quality && { quality }) } };
}

export function cameraStreamPath(camera: CameraShortcut, stream: CameraStream, local?: string) {
  const query = new URLSearchParams({ tab: stream.tab });
  if (local) {
    query.set('camera', camera.id);
    query.set('mode', stream.mode);
  } else {
    query.set('id', camera.id);
    if (stream.mode === 'xiaomi') query.set('engine', 'xiaomi');
  }
  if (stream.owner) query.set('view', stream.owner);
  if (stream.dual) query.set('dual', '1');
  if (stream.quality) query.set('quality', stream.quality);
  return (local ?? '/stream') + '?' + query;
}

export function cameraStreamAllowed(camera: CameraShortcut, stream: CameraStream) {
  return (
    camera.power === 'allowed' &&
    camera.freshness === 'current' &&
    (stream.mode === 'go2rtc'
      ? camera.go2rtc && (!stream.owner || camera.go2rtcRecording)
      : camera.direct && (!stream.dual || camera.shared) && (!stream.quality || camera.qualities))
  );
}

export function cameraControlIntent(value: unknown) {
  if (!object(value) || !isUuid(value.owner) || typeof value.id !== 'string' || !cameraId.test(value.id))
    return invalid();
  const { id, owner } = value;
  if (value.kind === 'quality') {
    if (Object.keys(value).length !== 5 || !isUuid(value.tab) || (value.quality !== 'low' && value.quality !== 'high'))
      return invalid();
    return { kind: value.kind, id, owner, tab: value.tab, quality: value.quality } as const;
  }
  if (value.kind !== 'step' || Object.keys(value).length !== 4) return invalid();
  const direction = directions.find(direction => direction === value.direction) ?? invalid();
  return { kind: value.kind, direction, owner, id } as const;
}

export const cameraMovePath = (id: string, owner: string) => '/api/devices/' + id + '/step?view=' + owner;
export const cameraQualityPath = (id: string) => '/api/devices/' + id + '/quality';

export function cameraPowerIntent(value: unknown) {
  if (
    !object(value) ||
    typeof value.id !== 'string' ||
    !cameraId.test(value.id) ||
    typeof value.group !== 'string' ||
    !value.group ||
    value.group.length > 128 ||
    /[\u0000-\u001f\u007f]/.test(value.group)
  )
    return invalid();
  const { id, group } = value;
  if (value.kind === 'read' && Object.keys(value).length === 3) return { id, group, kind: value.kind } as const;
  if (
    value.kind === 'change' &&
    Object.keys(value).length === 5 &&
    typeof value.on === 'boolean' &&
    typeof value.expected === 'boolean' &&
    value.on !== value.expected
  ) {
    return { id, group, kind: value.kind, on: value.on, expected: value.expected } as const;
  }
  return invalid();
}

export function decodeCameraPower(value: unknown) {
  if (
    !object(value) ||
    typeof value.on !== 'boolean' ||
    typeof value.verifiedAt !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.verifiedAt) ||
    !Number.isFinite(Date.parse(value.verifiedAt))
  )
    return invalid();
  return { on: value.on, verifiedAt: value.verifiedAt };
}

export const cameraPowerPath = (id: string) => '/api/devices/' + id + '/power';

export function cameraTalkIntent(value: unknown) {
  if (
    !object(value) ||
    typeof value.id !== 'string' ||
    !cameraId.test(value.id) ||
    !isUuid(value.view) ||
    !isUuid(value.lease) ||
    typeof value.generation !== 'number' ||
    !Number.isSafeInteger(value.generation) ||
    value.generation < 1
  )
    return invalid();
  const { id, view, lease, generation, action } = value;
  if ((action === 'start' || action === 'stop') && Object.keys(value).length === 5)
    return { id, view, lease, generation, action };
  if (action === 'start' && value.codec === 'pcma' && Object.keys(value).length === 6) {
    return { id, view, lease, generation, action, codec: value.codec };
  }
  const packets = value.packets;
  if (
    action !== 'frames' ||
    Object.keys(value).length !== 6 ||
    !Array.isArray(packets) ||
    !packets.length ||
    packets.length > 12 ||
    packets.some(
      packet =>
        typeof packet !== 'string' ||
        !packet.length ||
        packet.length > 856 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(packet),
    )
  )
    return invalid();
  return { id, view, lease, generation, action, packets };
}

export function cameraRecordingIntent(value: unknown) {
  if (
    !object(value) ||
    typeof value.camera !== 'string' ||
    !cameraId.test(value.camera) ||
    !isUuid(value.id) ||
    !isUuid(value.tab) ||
    !isUuid(value.view) ||
    !isUuid(value.generation) ||
    !['start', 'stop', 'status', 'ticket'].some(action => value.action === action) ||
    typeof value.audio !== 'boolean' ||
    Object.keys(value).length !== 7
  )
    return invalid();
  const { camera, action, id, tab, view, generation, audio } = value;
  return { camera, action: action as 'start' | 'stop' | 'status' | 'ticket', id, tab, view, generation, audio };
}
