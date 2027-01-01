import { Hint } from '../../../../../../shared/ui/react/Hint';
import { settingHelp } from './settingHelp';
import { Clock, LockKeyhole, RotateCw, SlidersHorizontal, Volume2, Waves, Wind } from 'lucide-react';
import {
  carpetSensitivityLevels,
  dndPolicyAvailable,
  idleOnlySettings,
  mopWashLevels,
  waterTemperatures,
  type DeviceSettings,
} from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import { LevelRow } from './LevelRow';
import { levelNames } from './levelNames';
import type { RobotSettingsProps, RowProps, SettingEntry } from './types';

export const switches = [
  ['autoMountMop', 'autoMountMopHint', RotateCw, 'carpet'],
  ['childLock', 'childLockHint', LockKeyhole, 'general'],
  ['carpetBoost', 'carpetBoostHint', Wind, 'carpet'],
  ['cleanCarpetsFirst', 'cleanCarpetsFirstHint', SlidersHorizontal, 'carpet'],
  ['sideBrushCarpetRotate', 'sideBrushCarpetRotateHint', RotateCw, 'carpet'],
  ['resumeCleaning', 'resumeCleaningHint', RotateCw, 'cleaning'],
  ['customizedCleaning', 'customizedCleaningHint', SlidersHorizontal, 'cleaning'],
  ['selfClean', 'selfCleanHint', Waves, 'washing'],
  ['smartMopWashing', 'smartMopWashingHint', Waves, 'washing'],
  ['hotWashing', 'hotWashingHint', Waves, 'washing'],
  ['ultraCleanMode', 'ultraCleanModeHint', Waves, 'washing'],
  ['autoAddDetergent', 'autoAddDetergentHint', Waves, 'washing'],
  ['moppingWithDetergent', 'moppingWithDetergentHint', Waves, 'washing'],
  ['autoDry', 'autoDryHint', Wind, 'drying'],
  ['silentDrying', 'silentDryingHint', Wind, 'drying'],
  ['mopExtend', 'mopExtendHint', Waves, 'edges'],
  ['sideReach', 'sideReachHint', RotateCw, 'edges'],
  ['collisionAvoidance', 'collisionAvoidanceHint', LockKeyhole, 'smart'],
  ['stainAvoidance', 'stainAvoidanceHint', Waves, 'smart'],
  ['floorDirection', 'floorDirectionHint', SlidersHorizontal, 'cleaning'],
  ['intensiveCarpet', 'intensiveCarpetHint', Wind, 'carpet'],
  ['gapCleaning', 'gapCleaningHint', Waves, 'edges'],
  ['mopUnderFurniture', 'mopUnderFurnitureHint', Waves, 'edges'],
  ['smartDrying', 'smartDryingHint', Wind, 'drying'],
  ['fillLight', 'fillLightHint', SlidersHorizontal, 'smart'],
  ['petFocusedCleaning', 'petFocusedCleaningHint', Wind, 'smart'],
  ['dndDisableResumeCleaning', 'dndDisableResumeCleaningHint', Clock, 'quiet'],
  ['dndDisableAutoEmpty', 'dndDisableAutoEmptyHint', Clock, 'quiet'],
  ['dndReduceVolume', 'dndReduceVolumeHint', Volume2, 'quiet'],
] as const;

type SwitchKey = (typeof switches)[number][0];
const dryingHours = [2, 3, 4] as const;

/** The switches the robot reports, without those that another setting makes meaningless. */
function shownSwitches(settings: DeviceSettings) {
  return switches.filter(
    ([key]) =>
      settings[key] != null &&
      (!key.startsWith('dnd') || dndPolicyAvailable(settings)) &&
      (key !== 'intensiveCarpet' || settings.carpetStrategy !== 'avoid') &&
      (key !== 'smartMopWashing' || settings.selfClean === true) &&
      ((key !== 'hotWashing' && key !== 'ultraCleanMode') ||
        (settings.selfClean === true && settings.smartMopWashing == null && settings.waterTemperature == null)),
  );
}

/** The settings that depend on a switch and are shown under it. */
function dependents(
  key: SwitchKey,
  settings: DeviceSettings,
  row: RowProps,
): Pick<SettingEntry, 'keys' | 'content'> | undefined {
  const { t } = row;
  if (key === 'autoDry') {
    const writable =
      settings.autoDry === true &&
      settings.smartDrying !== true &&
      settings.silentDrying !== true &&
      settings.dryingTime != null;
    const hours = settings.storedDryingTime ?? (writable ? settings.dryingTime : undefined);
    if (hours == null) return;
    const hint = settings.smartDrying == null ? 'manualDryingTimeHint' : 'dryingTimeHint';
    return {
      keys: ['dryingTime', hint],
      content: (
        <LevelRow
          {...row}
          disabled={row.disabled || !writable}
          id="drying-time"
          icon={Wind}
          label="dryingTime"
          hint={hint}
          current={hours}
          options={dryingHours}
          optionLabel={value => `${value} ${t('dryingHours')}`}
          change={value => ({ kind: 'dryingTime', value })}
        />
      ),
    };
  }
  if (key === 'selfClean') return washing(settings, row);
  if (
    key === 'smartMopWashing' &&
    settings.selfClean === true &&
    settings.smartMopWashing === false &&
    settings.waterTemperature != null
  )
    return {
      keys: ['waterTemperature', 'waterTemperatureHint'],
      content: (
        <LevelRow
          {...row}
          id="wash-temperature"
          icon={Waves}
          label="waterTemperature"
          hint="waterTemperatureHint"
          current={settings.waterTemperature}
          options={waterTemperatures}
          optionLabel={value => t(levelNames.waterTemperature[value])}
          change={value => ({ kind: 'waterTemperature', value })}
        />
      ),
    };
  if (key === 'autoMountMop' && settings.carpetStrategy === 'removeMop')
    return { keys: [], content: <p className="info-copy">{t('autoMountMopLocked')}</p> };
  if (key === 'carpetBoost' && settings.carpetBoost === true && settings.carpetSensitivity != null)
    return {
      keys: ['carpetSensitivity', 'carpetSensitivityHint'],
      content: (
        <LevelRow
          {...row}
          id="carpet-sensitivity"
          icon={SlidersHorizontal}
          label="carpetSensitivity"
          hint="carpetSensitivityHint"
          current={settings.carpetSensitivity}
          options={carpetSensitivityLevels}
          optionLabel={value => t(levelNames.carpetSensitivity[value])}
          change={value => ({ kind: 'carpetSensitivity', value })}
        />
      ),
    };
}

function washing(settings: DeviceSettings, row: RowProps): Pick<SettingEntry, 'keys' | 'content'> {
  const { t } = row;
  const frequency = settings.washFrequency;
  const writable =
    settings.selfClean === true &&
    settings.smartMopWashing == null &&
    settings.waterTemperature == null &&
    settings.ultraCleanMode !== true &&
    settings.mopWashLevel != null;
  const level = settings.storedMopWashLevel ?? (writable ? settings.mopWashLevel : undefined);
  return {
    keys: [
      ...(frequency ? (['washFrequency', 'washFrequencyReadOnly'] as const) : []),
      ...(level != null ? (['mopWashLevel', 'mopWashLevelHint'] as const) : []),
    ],
    content: (
      <>
        {frequency && (
          <div className="robot-setting-row">
            <span className="small-icon">
              <Waves size={17} />
            </span>
            <div>
              <strong>{t('washFrequency')}</strong>
              <small>{t('washFrequencyReadOnly')}</small>
            </div>
            <span className="robot-setting-value">
              {frequency.method === 'area'
                ? `${t('washFrequencyArea')} · ${frequency.interval} ${t('washAreaUnit')}`
                : frequency.method === 'time'
                  ? `${t('washFrequencyTime')} · ${frequency.interval} ${t('washTimeUnit')}`
                  : t(frequency.method === 'room' ? 'washFrequencyRoom' : 'washFrequencySmart')}
            </span>
          </div>
        )}
        {level != null && (
          <LevelRow
            {...row}
            disabled={row.disabled || !writable}
            id="mop-wash-level"
            icon={Waves}
            label="mopWashLevel"
            hint={writable ? 'mopWashLevelHint' : 'mopWashLevelReadOnly'}
            current={level}
            options={mopWashLevels}
            optionLabel={value => t(levelNames.mopWashLevel[value])}
            change={value => ({ kind: 'mopWashLevel', value })}
          />
        )}
      </>
    ),
  };
}

/** Every reported switch, each with the settings that depend on it. */
export function switchEntries({ settings, disabled, idle, t, save }: RobotSettingsProps): SettingEntry[] {
  if (!settings) return [];
  return shownSwitches(settings).map(([key, hint, Icon, group]) => {
    const splitDetergent = key === 'autoAddDetergent' && settings.moppingWithDetergent != null;
    const label: TextKey = splitDetergent ? 'mopWashingWithDetergent' : key;
    const detail: TextKey = splitDetergent ? 'mopWashingWithDetergentHint' : hint;
    const more = dependents(key, settings, { disabled, t, save });
    const mountingLocked = key === 'autoMountMop' && settings.carpetStrategy === 'removeMop';
    const whenIdle = idleOnlySettings.has(key);
    return {
      group,
      id: key,
      keys: [key, hint, label, detail, ...(more?.keys ?? [])],
      whenIdle,
      content: (
        <>
          <Hint as="div" text={t(settingHelp(key, detail))}>
            {description => (
              <div className="robot-setting-row">
                <span className="small-icon">
                  <Icon size={17} />
                </span>
                <div>
                  <strong>{t(label)}</strong>
                  <small>{t(detail)}</small>
                </div>
                <button
                  {...description}
                  type="button"
                  className="settings-switch"
                  role="switch"
                  aria-label={t(label)}
                  aria-checked={settings[key] === true}
                  disabled={disabled || (whenIdle && !idle) || mountingLocked}
                  onClick={() => void save({ kind: key, value: settings[key] !== true })}
                >
                  <span />
                </button>
              </div>
            )}
          </Hint>
          {more?.content}
        </>
      ),
    };
  });
}
