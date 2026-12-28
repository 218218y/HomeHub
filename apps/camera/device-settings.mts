// Settings of the camera itself: which exist, which values they take, and one write at a time for each camera.
import type { CameraTarget } from './device-inventory.mts';
import { isPercentage, validCameraObservations } from './device-observations.mts';
import { DeviceError } from './device-protocol.mts';
import { runTool } from './device-tool.mts';

// AW200 settings were read successfully. Power changes require separate hardware qualification.
export const hasReadOnlyCameraSettings = (target: CameraTarget | null | undefined) =>
  !!target && !target.missing && target.model === 'isa.camera.hlc9a' && (target.lens === '0' || !target.lens);

const cameraSettingNames = new Set([
  'surveillance',
  'motionTracking',
  'humanTracking',
  'indicatorLight',
  'timeWatermark',
  'wideDynamicRange',
  'lowLightColor',
  'distortionCorrection',
  'aiFrame',
  'detectPeople',
  'detectMotion',
  'detectPets',
  'detectCrying',
  'detectSound',
  'speakerMute',
  'dualHDR',
]);
const numericCameraSettings = new Map([
  ['detectionSensitivity', [0, 1, 2, 3]],
  ['alarmInterval', Array.from({ length: 30 }, (_, index) => index + 1)],
  ['nightShot', [0, 1, 2]],
  ['imageRollover', [0, 180]],
  ['hdrMode', [0, 1, 2]],
  ['powerFrequency', [0, 1]],
]);
const validSettingValue = (key: string, value: unknown) => {
  if (key === 'speakerVolume') return isPercentage(value);
  return numericCameraSettings.has(key)
    ? numericCameraSettings.get(key)!.includes(value as number)
    : cameraSettingNames.has(key) && typeof value === 'boolean';
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// A change names the setting, the value the page saw, and the new value.
export function validSettingChange(request: Record<string, unknown> | null | undefined): request is {
  setting: string;
  expected: unknown;
} {
  if (!request || Object.keys(request).length !== 3) return false;
  const { setting, expected } = request as { setting: string; expected: unknown };
  return (
    validSettingValue(setting, expected) &&
    validSettingValue(setting, cameraSettingNames.has(setting) ? request.on : request.value)
  );
}

function validOptionLabel(key: string, value: unknown, label: unknown): boolean {
  if (typeof label !== 'string') return false;
  switch (key) {
    case 'alarmInterval':
      return label === 'minutes';
    case 'detectionSensitivity':
      return /^(low|medium|high)$/.test(label);
    case 'powerFrequency':
      return label === (value === 0 ? '50 Hz' : '60 Hz');
    default:
      return /^(on|off|automatic|(?:0|180)°)$/.test(label);
  }
}

// The choices of one numeric setting contain its present value, each value once.
function validOptions(key: string, options: unknown, current: unknown) {
  if (!Array.isArray(options) || !options.length || options.length > (key === 'alarmInterval' ? 30 : 5)) return false;
  const choices = options as ({ value: unknown; label: unknown } | null)[];
  return (
    choices.every(
      option => option && validSettingValue(key, option.value) && validOptionLabel(key, option.value, option.label),
    ) &&
    new Set(choices.map(option => option!.value)).size === choices.length &&
    choices.some(option => option!.value === current)
  );
}

export function validSettingsReply(result: Record<string, unknown> | null | undefined) {
  const { values, options, writable, observations } = result ?? {};
  if (!isRecord(values) || !Array.isArray(writable)) return false;
  if (options !== undefined && !isRecord(options)) return false;
  return (
    (observations === undefined || validCameraObservations(observations)) &&
    Object.entries(values).every(([key, value]) => validSettingValue(key, value)) &&
    Object.keys(values).every(key => !numericCameraSettings.has(key) || options?.[key]) &&
    writable.every((key: unknown) => typeof key === 'string' && Object.hasOwn(values, key)) &&
    Object.entries(options ?? {}).every(
      ([key, choices]) =>
        numericCameraSettings.has(key) && Object.hasOwn(values, key) && validOptions(key, choices, values[key]),
    )
  );
}

export function createCameraSettings() {
  const settingWrites = new Set<string>();

  // Also taken by a power change: both write to the same camera.
  async function changeSetting<T>(target: CameraTarget, work: () => Promise<T>) {
    if (settingWrites.has(target.group)) throw new DeviceError('cameraBusy', 409);
    settingWrites.add(target.group);
    try {
      return await work();
    } finally {
      settingWrites.delete(target.group);
    }
  }

  async function run(
    target: CameraTarget,
    settings: object | undefined,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const reply = await runTool(target, 'cameraSettings', settings ? { settings } : {}, signal);
    const result = JSON.parse(reply.toString());
    if (!validSettingsReply(result)) throw new DeviceError('cameraSettingsUnverified', 502);
    return result;
  }

  return {
    changeSetting,
    read: (target: CameraTarget, signal: AbortSignal) => run(target, undefined, signal),
    // Once the write begins, complete readback even if the browser closes.
    write: (target: CameraTarget, change: object) =>
      changeSetting(target, () => run(target, change, AbortSignal.timeout(26000))),
  };
}
