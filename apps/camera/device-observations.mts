const recordingModes = ['continuous', 'motion', 'off'] as const;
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

export type CameraObservations = {
  recordingMode?: (typeof recordingModes)[number];
  sdStatus?: (typeof cardStatuses)[number];
  localStorage?: boolean;
  sdFreePercent?: number;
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
  return Object.entries(value).every(([key, item]) => {
    switch (key) {
      case 'recordingMode':
        return recordingModes.includes(item);
      case 'sdStatus':
        return cardStatuses.includes(item);
      case 'sdFreePercent':
        return isPercentage(item);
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
