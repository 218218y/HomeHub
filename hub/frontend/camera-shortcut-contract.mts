const identity = /^(?:device-)?[a-f0-9]{24}$/;
const cameraId = /^[a-f0-9]{24}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const directions = ['up', 'left', 'right', 'down'] as const;
export type CameraDirection = typeof directions[number];
export type CameraStream = { mode: 'go2rtc' | 'xiaomi'; tab: string; owner?: string; dual?: true; quality?: 'low' | 'high' };
export type CameraShortcut = {
  id: string; layoutId: string; name: string; go2rtc: boolean; direct: boolean;
  poweredOff: boolean; move: boolean; shared: boolean; qualities: boolean;
};

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = (): never => { throw new Error('Invalid Camera shortcut data'); };
export const cameraShortcutIdentity = (value: unknown): value is string => typeof value === 'string' && identity.test(value);
const isUuid = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);

export function cameraInventoryPath(layoutId: string) {
  if (!cameraShortcutIdentity(layoutId)) return invalid();
  return '/api/cameras?homeShortcut=' + layoutId;
}

export function projectCameraShortcut(layoutId: string, input: unknown): CameraShortcut | null {
  if (!cameraShortcutIdentity(layoutId) || !object(input) || !Array.isArray(input.cameras) || typeof input.inventoryAvailable !== 'boolean') return invalid();
  const selected = input.cameras.filter(row => object(row) && (row.layoutId ?? row.id) === layoutId);
  if (!selected.length) return null;
  const row = selected[0];
  if (selected.length !== 1 || !object(row) || typeof row.id !== 'string' || !cameraId.test(row.id) ||
      typeof row.name !== 'string' || !row.name || (row.alias !== undefined && typeof row.alias !== 'string')) return invalid();
  if (input.cameras.some(other => other !== row && object(other) && other.id === row.id)) return invalid();
  const capabilities = row.features;
  if (capabilities !== undefined && (!object(capabilities) || (capabilities.id !== undefined && capabilities.id !== row.id))) return invalid();
  const features = input.inventoryAvailable && object(capabilities) ? capabilities : {};
  const direct = features.direct === true;
  return { id: row.id, layoutId, name: (row.alias || row.name).replaceAll('_', ' '),
    go2rtc: input.go2rtcAvailable === true && row.go2rtcAvailable === true,
    direct, poweredOff: features.poweredOff === true, move: direct && features.move === true,
    shared: direct && features.sharedLive === true, qualities: direct && features.liveQuality === true };
}

export function decodeCameraShortcut(layoutId: string, input: unknown): CameraShortcut | null {
  if (!object(input)) return invalid();
  const row = input.camera;
  if (row === null) return null;
  if (!object(row) || row.layoutId !== layoutId || typeof row.id !== 'string' || !cameraId.test(row.id) || typeof row.name !== 'string' ||
      typeof row.go2rtc !== 'boolean' || typeof row.direct !== 'boolean' || typeof row.poweredOff !== 'boolean' ||
      typeof row.move !== 'boolean' || typeof row.shared !== 'boolean' || typeof row.qualities !== 'boolean') return invalid();
  return { id: row.id, layoutId, name: row.name, go2rtc: row.go2rtc, direct: row.direct, poweredOff: row.poweredOff,
    move: row.move, shared: row.shared, qualities: row.qualities };
}

export function cameraStreamOptions(query: URLSearchParams): { id: string; stream: CameraStream } {
  if ([...query.keys()].some(key => !['camera', 'mode', 'tab', 'view', 'dual', 'quality'].includes(key) || query.getAll(key).length !== 1)) return invalid();
  const id = query.get('camera');
  const mode = query.get('mode'), tab = query.get('tab'), owner = query.get('view'), dual = query.get('dual'), quality = query.get('quality');
  if (!id || !cameraId.test(id) || !isUuid(tab)) return invalid();
  if (mode === 'go2rtc' && owner === null && dual === null && quality === null) return { id, stream: { mode, tab } };
  if (mode !== 'xiaomi' || !isUuid(owner) || (dual !== null && dual !== '1') ||
      (quality !== null && quality !== 'low' && quality !== 'high')) return invalid();
  return { id, stream: { mode, tab, owner, ...(dual === '1' && { dual: true }), ...(quality && { quality }) } };
}

export function cameraStreamPath(camera: CameraShortcut, stream: CameraStream, local?: string) {
  const query = new URLSearchParams({ tab: stream.tab });
  if (local) {
    query.set('camera', camera.id);
    query.set('mode', stream.mode);
  }
  else {
    query.set('id', camera.id);
    if (stream.mode === 'xiaomi') query.set('engine', 'xiaomi');
  }
  if (stream.owner) query.set('view', stream.owner);
  if (stream.dual) query.set('dual', '1');
  if (stream.quality) query.set('quality', stream.quality);
  return (local ?? '/stream') + '?' + query;
}

export function cameraStreamAllowed(camera: CameraShortcut, stream: CameraStream) {
  return !camera.poweredOff && (stream.mode === 'go2rtc' ? camera.go2rtc :
    camera.direct && (!stream.dual || camera.shared) && (!stream.quality || camera.qualities));
}

export function cameraControlIntent(value: unknown) {
  if (!object(value) || !isUuid(value.owner) ||
      typeof value.id !== 'string' || !cameraId.test(value.id)) return invalid();
  const { id, owner } = value;
  if (value.kind === 'quality') {
    if (Object.keys(value).length !== 5 || !isUuid(value.tab) || (value.quality !== 'low' && value.quality !== 'high')) return invalid();
    return { kind: value.kind, id, owner, tab: value.tab, quality: value.quality } as const;
  }
  if (value.kind !== 'step' || Object.keys(value).length !== 4) return invalid();
  const direction = directions.find(direction => direction === value.direction) ?? invalid();
  return { kind: value.kind, direction, owner, id } as const;
}

export const cameraMovePath = (id: string, owner: string) => '/api/devices/' + id + '/step?view=' + owner;
export const cameraQualityPath = (id: string) => '/api/devices/' + id + '/quality';
