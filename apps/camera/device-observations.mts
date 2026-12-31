const recordingModes = ['continuous', 'motion', 'off'] as const;
export type RecordingMode = (typeof recordingModes)[number];
export const isRecordingMode = (value: unknown): value is RecordingMode =>
  recordingModes.includes(value as RecordingMode);
const cardStatuses = [
  'ready',
  'absent',
  'full',
  'fault',
  'formatting',
  'ejected',
  'repairing',
  'ejecting',
  'uninitialized',
  'lowSpace',
  'incompatible',
] as const;
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;

export type SurveillanceWindow = { start: string; end: string };
export function validSurveillanceWindow(value: unknown): value is SurveillanceWindow {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2) return false;
  const { start, end } = value as Partial<SurveillanceWindow>;
  return typeof start === 'string' && clock.test(start) && typeof end === 'string' && clock.test(end);
}

export const clockWithSeconds = (value: string) => (value.length === 5 ? value + ':00' : value);

/** The cameras report a whole day as midnight to 23:59:59, and some as midnight to 23:59:00. */
export const isWholeDay = ({ start, end }: SurveillanceWindow) =>
  clockWithSeconds(start) === '00:00:00' && end.startsWith('23:59');

export type Preset = { id: number; name: string; revision: string; active: boolean };
export function validPreset(item: unknown): item is Preset {
  if (!item || typeof item !== 'object' || Object.keys(item).length !== 4) return false;
  const { id, name, revision, active } = item as Preset;
  return (
    Number.isInteger(id) &&
    id >= 1 &&
    id <= 64 &&
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 128 &&
    typeof revision === 'string' &&
    /^[a-f0-9]{64}$/.test(revision) &&
    typeof active === 'boolean'
  );
}
export type CameraObservations = {
  presets?: Preset[];
  positions?: string[];
  patrolWindow?: string;
  recordingMode?: RecordingMode;
  sdStatus?: (typeof cardStatuses)[number];
  localStorage?: boolean;
  sdFreePercent?: number;
  sdTotalKiB?: number;
  sdFreeKiB?: number;
  sdStatusCode?: number;
  surveillanceStart?: string;
  surveillanceEnd?: string;
  detectMotion?: boolean;
  detectPeople?: boolean;
  detectSound?: boolean;
};

export function isPercentage(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100;
}

export function validCameraObservations(value: unknown): value is CameraObservations {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { surveillanceStart, surveillanceEnd } = value as CameraObservations;
  if ((surveillanceStart === undefined) !== (surveillanceEnd === undefined)) return false;
  const { sdTotalKiB, sdFreeKiB, sdFreePercent } = value as CameraObservations;
  if (sdTotalKiB !== undefined || sdFreeKiB !== undefined) {
    if (
      !sdTotalKiB ||
      sdFreeKiB === undefined ||
      sdFreeKiB > sdTotalKiB ||
      sdFreePercent === undefined ||
      Math.abs(sdFreePercent - (sdFreeKiB * 100) / sdTotalKiB) > 1e-6
    )
      return false;
  }
  return Object.entries(value).every(([key, item]) => {
    switch (key) {
      case 'presets':
        return (
          Array.isArray(item) &&
          item.length > 0 &&
          item.length <= 64 &&
          item.every(validPreset) &&
          new Set(item.map(p => p.id)).size === item.length &&
          new Set(item.map(p => p.revision)).size === 1 &&
          item.filter(p => p.active).length <= 1
        );
      case 'positions':
        return (
          Array.isArray(item) &&
          item.length <= 64 &&
          item.every(x => typeof x === 'string' && x.length > 0 && x.length <= 128)
        );
      case 'patrolWindow':
        return typeof item === 'string' && item.split('–').length === 2 && item.split('–').every(x => clock.test(x));
      case 'recordingMode':
        return isRecordingMode(item);
      case 'sdStatus':
        return cardStatuses.includes(item);
      case 'sdFreePercent':
        return typeof item === 'number' && Number.isFinite(item) && item >= 0 && item <= 100;
      case 'sdTotalKiB':
      case 'sdFreeKiB':
        return typeof item === 'number' && Number.isSafeInteger(item) && item >= 0 && item <= 2 ** 31;
      case 'sdStatusCode':
        return typeof item === 'number' && Number.isInteger(item) && item >= 0 && item <= 100;
      case 'surveillanceStart':
      case 'surveillanceEnd':
        return typeof item === 'string' && clock.test(item);
      case 'localStorage':
      case 'detectMotion':
      case 'detectPeople':
      case 'detectSound':
        return typeof item === 'boolean';
      default:
        return false;
    }
  });
}
