// Settings of the camera itself: which exist, which values they take, and one write at a time for each camera.
import { recordingIndexKey } from './recording-catalog-service.mts';
import { randomUUID } from 'node:crypto';
import type { CameraTarget } from './device-inventory.mts';
import {
  clockWithSeconds,
  isPercentage,
  isRecordingMode,
  validCameraObservations,
  validBounds,
  validSurveillanceWindow,
  type RecordingMode,
} from './device-observations.mts';
import { DeviceError } from './device-protocol.mts';
import { runTool } from './device-tool.mts';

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
  'cruiseActive',
  'warningActive',
  'warningLight',
  'warningAudio',
  'zoneActive',
  'virtualFence',
  'fenceEntry',
  'fenceExit',
  'fenceOutline',
  'zoneOutline',
  'petTracking',
]);
const numericCameraSettings = new Map([
  ['crySensitivity', [0, 1, 2]],
  ['detectionSensitivity', [0, 1, 2, 3]],
  ['alarmInterval', Array.from({ length: 30 }, (_, index) => index + 1)],
  ['nightShot', [0, 1, 2]],
  ['imageRollover', [0, 180]],
  ['cruiseMinutes', [10, 15]],
  ['cruiseMode', [0, 1]],
  ['warningPattern', [1, 3]],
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
const observationOnly = new Set(['cruiseActive', 'warningActive']);
const inactiveRequired = new Map([
  ['cruiseMode', 'cruiseActive'],
  ['cruiseMinutes', 'cruiseActive'],
  ['warningPattern', 'warningActive'],
  ['warningLight', 'warningActive'],
  ['warningAudio', 'warningActive'],
  ['zoneOutline', 'zoneActive'],
]);

export function validSettingChange(request: Record<string, unknown> | null | undefined): request is {
  setting: string;
  expected: unknown;
} {
  if (!request || Object.keys(request).length !== 3) return false;
  const { setting, expected } = request as { setting: string; expected: unknown };
  if (setting === 'ruleDetection') {
    const keys = new Set([
      'surveillance',
      'motionTracking',
      'humanTracking',
      'detectMotion',
      'detectPeople',
      'detectPets',
      'detectSound',
      'detectCrying',
    ]);
    return (
      (expected === 'check' || expected === 'do') &&
      isRecord(request.value) &&
      Object.keys(request.value).length > 0 &&
      Object.entries(request.value).every(([key, v]) => keys.has(key) && typeof v === 'boolean')
    );
  }
  if (setting === 'zoneBounds' || setting === 'fenceBounds') return validBounds(expected) && validBounds(request.value);
  if (observationOnly.has(setting)) return false;
  if (setting === 'surveillanceWindow' || setting === 'patrolWindow' || setting === 'warningWindow') {
    const { value } = request;
    return (
      validSurveillanceWindow(expected) &&
      validSurveillanceWindow(value) &&
      clockWithSeconds(value.start) !== clockWithSeconds(value.end)
    );
  }
  return (
    validSettingValue(setting, expected) &&
    validSettingValue(setting, cameraSettingNames.has(setting) ? request.on : request.value)
  );
}

function validOptionLabel(key: string, value: unknown, label: unknown): boolean {
  if (typeof label !== 'string') return false;
  switch (key) {
    case 'cruiseMode':
      return label === (value === 0 ? 'panorama' : 'waypoints');
    case 'warningPattern':
      return label === (value === 1 ? 'slowFlash' : 'steady');
    case 'cruiseMinutes':
    case 'alarmInterval':
      return label === 'minutes';
    case 'crySensitivity':
      return label === ['low', 'medium', 'high'][Number(value)];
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
    (result?.surveillanceWindowWritable === undefined ||
      (result.surveillanceWindowWritable === true &&
        validCameraObservations(observations) &&
        observations.surveillanceStart !== undefined &&
        observations.surveillanceEnd !== undefined)) &&
    (observations === undefined || validCameraObservations(observations)) &&
    Object.entries(values).every(([key, value]) => validSettingValue(key, value)) &&
    Object.keys(values).every(key => !numericCameraSettings.has(key) || options?.[key]) &&
    writable.every((key: unknown) => {
      if (typeof key !== 'string' || !Object.hasOwn(values, key) || observationOnly.has(key)) return false;
      const required = inactiveRequired.get(key);
      return !required || values[required] === false;
    }) &&
    Object.entries(options ?? {}).every(
      ([key, choices]) =>
        numericCameraSettings.has(key) && Object.hasOwn(values, key) && validOptions(key, choices, values[key]),
    )
  );
}

const storageActions = ['format', 'restart', 'recordingMode', 'localStorage'] as const;
type StorageAction = (typeof storageActions)[number];
type StorageGrant = {
  actions: StorageAction[];
  ticket: string;
  ends: number;
  group: string;
  modes: RecordingMode[];
  total?: number | undefined;
  source: string;
};

export function storageRequest(request: unknown, grant: StorageGrant | undefined, target: CameraTarget, now: number) {
  if (
    !isRecord(request) ||
    !grant ||
    grant.source !== recordingIndexKey(target, undefined) ||
    grant.group !== target.group ||
    grant.ends <= now ||
    request.ticket !== grant.ticket ||
    !grant.actions.includes(request.action as StorageAction)
  )
    return;
  const { action, expected, value, confirmation } = request;
  const count = Object.keys(request).length;
  // A damaged card reports no capacity, and formatting is what repairs it.
  if (action === 'format' && count === 3 && confirmation === 'פרמוט') return { action, capacity: grant.total ?? 0 };
  if (action === 'restart' && count === 3 && confirmation === 'restart') return { action };
  if (count !== 4 || expected === value) return;
  if (action === 'recordingMode' && [expected, value].every(mode => grant.modes.includes(mode as RecordingMode)))
    return { action, expected, value };
  if (action === 'localStorage' && typeof expected === 'boolean' && typeof value === 'boolean')
    return { action, expected, value };
}

export function createCameraSettings() {
  const grants = new Map<string, StorageGrant>();

  async function read(target: CameraTarget, signal: AbortSignal) {
    const report = await run(target, undefined, signal);
    const { storageActions: actions, recordingModes: modes = [], observations = {} } = report;
    if (
      !Array.isArray(actions) ||
      !actions.length ||
      !actions.every(a => storageActions.includes(a)) ||
      !Array.isArray(modes) ||
      !modes.every(isRecordingMode) ||
      !validCameraObservations(observations)
    )
      return report;

    const ticket = randomUUID();
    const now = Date.now();
    for (const [id, g] of grants) if (g.ends <= now) grants.delete(id);
    if (grants.size >= 1024) grants.delete(grants.keys().next().value!);
    grants.set(ticket, {
      actions,
      modes,
      ticket,
      ends: now + 120000,
      group: target.group,
      source: recordingIndexKey(target, undefined),
      total: observations.sdTotalKiB,
    });
    return { ...report, storageTicket: ticket, storageActions: actions };
  }

  async function storage(
    target: CameraTarget,
    request: Record<string, unknown>,
    maintain: <T>(work: () => Promise<T>) => Promise<T>,
  ) {
    const token = request.ticket;
    if (typeof token !== 'string') throw new DeviceError('invalidRequest', 400);
    const grant = grants.get(token);
    const command = storageRequest(request, grant, target, Date.now());
    if (!command || !grant) throw new DeviceError('cameraStorageConfirmationExpired', 409);
    // Consume before any await. A lost answer cannot replay an action.
    grants.delete(token);
    for (const [key, other] of grants) if (other.group === target.group) grants.delete(key);
    return changeSetting(target, async () => {
      const maintenance = command.action === 'format' || command.action === 'restart';
      const execute = async () => {
        if (Date.now() >= grant.ends) throw new DeviceError('cameraStorageConfirmationExpired', 409);
        const body = await runTool(target, 'cameraSettings', { storage: command }, AbortSignal.timeout(26000));
        const result = JSON.parse(body.toString());
        if (result?.storageResult !== (maintenance ? 'accepted' : 'verified'))
          throw new DeviceError('cameraSettingsUnverified', 502);
        return { storageResult: result.storageResult };
      };
      return maintenance ? maintain(execute) : execute();
    });
  }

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
    read,
    storage,
    // Once the write begins, complete readback even if the browser closes.
    write: (target: CameraTarget, change: object) =>
      changeSetting(target, () => run(target, change, AbortSignal.timeout(26000))),
  };
}
