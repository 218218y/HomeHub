import { Hint } from '../../../../../../shared/ui/react/Hint';
import { RotateCw, SlidersHorizontal, Waves, Wind } from 'lucide-react';
import {
  autoEmptyModes,
  batteryChargeLimits,
  carpetStrategies,
  mopExtendFrequencies,
  mopPadSwingModes,
  mopPressures,
  mopTemperatures,
  observedDndTaskList,
  secondCleaningModes,
} from '../../../../packages/api-contracts';
import { DailySchedule } from './DailySchedule';
import { LegacyDnd } from './LegacyDnd';
import { LevelRow } from './LevelRow';
import { levelNames } from './levelNames';
import { QuietWindows } from './QuietWindows';
import { switchEntries } from './SwitchEntry';
import type { RobotSettingsProps, RowProps, SettingEntry } from './types';

const dndMissing = {
  notReported: 'dndNotReported',
  stale: 'dndStale',
  unreadable: 'dndUnreadable',
} as const;

/** For a setting of the job itself, which waits for a free robot. */
const idleRow = ({ disabled, idle, t, save }: RobotSettingsProps): RowProps => ({
  disabled: disabled || !idle,
  t,
  save,
});

function emptyingEntries(props: RobotSettingsProps): SettingEntry[] {
  const { settings, disabled, t, save } = props;
  const mode = settings?.autoEmptyMode;
  if (mode === undefined) return [];
  const row: RowProps = { disabled, t, save };
  const labels = {
    off: 'autoEmptyOff',
    standard: 'autoEmptyStandard',
    high: 'autoEmptyHigh',
    low: 'autoEmptyLow',
  } as const;
  return [
    {
      group: 'emptying',
      id: 'auto-empty',
      whenIdle: false,
      keys: ['autoEmptyEnabled', 'autoEmptyMode', 'autoEmptyHint', ...Object.values(labels)],
      content:
        mode === null ? (
          <p className="info-copy" role="status">
            {t('autoEmptyUnavailable')}
          </p>
        ) : (
          <>
            <Hint as="div" text={t('autoEmptyModeHelp')}>
              {description => (
                <div className="robot-setting-row">
                  <span className="small-icon">
                    <Wind size={17} />
                  </span>
                  <div>
                    <strong>{t('autoEmptyEnabled')}</strong>
                    <small>{t('autoEmptyHint')}</small>
                  </div>
                  <button
                    {...description}
                    type="button"
                    role="switch"
                    className="settings-switch"
                    aria-label={t('autoEmptyEnabled')}
                    aria-checked={mode !== 'off'}
                    disabled={row.disabled}
                    onClick={() => void save({ kind: 'autoEmptyMode', value: mode === 'off' ? 'standard' : 'off' })}
                  >
                    <span />
                  </button>
                </div>
              )}
            </Hint>
            <LevelRow
              {...row}
              id="auto-empty-mode"
              icon={Wind}
              label="autoEmptyMode"
              hint="autoEmptyModeHint"
              current={mode}
              options={mode === 'off' ? autoEmptyModes : autoEmptyModes.slice(1)}
              optionDisabled={value => value === 'off'}
              optionLabel={value => t(labels[value])}
              change={value => ({ kind: 'autoEmptyMode', value })}
            />
          </>
        ),
    },
  ];
}

function moppingEntries(props: RobotSettingsProps): SettingEntry[] {
  const { settings, t } = props;
  const row = idleRow(props);
  const entries: SettingEntry[] = [];
  const pressure = settings?.mopPressure;
  if (pressure != null && mopPressures.includes(pressure))
    entries.push({
      group: 'cleaning',
      id: 'mop-pressure',
      keys: ['mopPressure', 'mopPressureHint'],
      whenIdle: true,
      content: (
        <LevelRow
          {...row}
          id="mop-pressure"
          icon={SlidersHorizontal}
          label="mopPressure"
          hint="mopPressureHint"
          current={pressure}
          options={mopPressures}
          optionLabel={value => t(levelNames.mopPressure[value])}
          change={value => ({ kind: 'mopPressure', value })}
        />
      ),
    });
  const temperature = settings?.mopTemperature;
  if (temperature != null && mopTemperatures.includes(temperature))
    entries.push({
      group: 'cleaning',
      id: 'mop-temperature',
      keys: ['mopTemperature', 'mopTemperatureHint'],
      whenIdle: true,
      content: (
        <LevelRow
          {...row}
          id="mop-temperature"
          icon={SlidersHorizontal}
          label="mopTemperature"
          hint="mopTemperatureHint"
          current={temperature}
          options={mopTemperatures}
          optionLabel={value => t(levelNames.mopTemperature[value])}
          change={value => ({ kind: 'mopTemperature', value })}
        />
      ),
    });
  return entries;
}

/** The charge limit, the charging window and the quiet hours. */
function quietEntries(props: RobotSettingsProps): SettingEntry[] {
  const { settings, disabled, t, save } = props;
  const row: RowProps = { disabled, t, save };
  const entries: SettingEntry[] = [];
  const limit = batteryChargeLimits.find(value => value === settings?.batteryChargeLimit);
  if (limit != null)
    entries.push({
      group: 'quiet',
      id: 'battery-charge-limit',
      keys: ['batteryChargeLimit', 'batteryChargeLimitHint'],
      whenIdle: false,
      content: (
        <LevelRow
          {...row}
          id="battery-charge-limit"
          icon={SlidersHorizontal}
          label="batteryChargeLimit"
          hint="batteryChargeLimitHint"
          current={limit}
          options={batteryChargeLimits}
          optionLabel={value => `${value}%`}
          change={value => ({ kind: 'batteryChargeLimit', value })}
        />
      ),
    });
  const charging = settings?.offPeakCharging;
  if (charging != null)
    entries.push({
      group: 'quiet',
      id: 'charging',
      keys: ['offPeakCharging', 'offPeakChargingHint'],
      whenIdle: false,
      content: (
        <DailySchedule key={`${charging.enabled}/${charging.start}/${charging.end}`} current={charging} {...row} />
      ),
    });
  const list = observedDndTaskList(settings);
  const dnd = list == null ? settings?.dndSchedule : undefined;
  const missing = dnd == null && list == null ? settings?.dndUnavailable : undefined;
  if (missing)
    entries.push({
      group: 'quiet',
      id: 'dndUnavailable',
      keys: ['dndSchedule', dndMissing[missing]],
      whenIdle: false,
      content: (
        <div className="info-copy">
          <strong>{t('dndSchedule')}</strong>
          <p>{t(dndMissing[missing])}</p>
        </div>
      ),
    });
  if (dnd != null)
    entries.push({
      group: 'quiet',
      id: 'dnd',
      keys: ['dndSchedule', 'dndScheduleHint'],
      whenIdle: false,
      content:
        dnd.source === 'task' ? (
          <DailySchedule key={`dnd/${dnd.enabled}/${dnd.start}/${dnd.end}`} current={dnd} dnd {...row} />
        ) : (
          <LegacyDnd key="dnd-legacy" current={dnd} {...row} />
        ),
    });
  if (list != null)
    entries.push({
      group: 'quiet',
      id: 'dndList',
      keys: [
        'dndSchedule',
        'dndTaskListHint',
        ...(list.managementSupported === true ? (['dndNewTask', 'dndDeleteTask'] as const) : []),
      ],
      whenIdle: false,
      content: <QuietWindows key={list.revision} list={list} {...row} />,
    });
  return entries;
}

function carpetEntries(props: RobotSettingsProps): SettingEntry[] {
  const { settings, disabled, t, save } = props;
  const strategy = settings?.carpetStrategy;
  if (strategy == null) return [];
  const row: RowProps = { disabled, t, save };
  // Leaving the pads at the station needs automatic pad mounting.
  const unavailable = (value: typeof strategy) => value === 'removeMop' && settings?.autoMountMop !== true;
  const options = carpetStrategies.filter(value => !unavailable(value) || strategy === value);
  return [
    {
      group: 'carpet',
      id: 'carpetStrategy',
      keys: ['carpetStrategy', 'carpetStrategyHint'],
      whenIdle: false,
      content: (
        <LevelRow
          {...row}
          id="carpet-strategy"
          icon={SlidersHorizontal}
          label="carpetStrategy"
          hint="carpetStrategyHint"
          current={strategy}
          options={options}
          optionLabel={value => t(levelNames.carpetStrategy[value])}
          change={value => ({ kind: 'carpetStrategy', value })}
          optionDisabled={unavailable}
        />
      ),
    },
  ];
}

function edgeEntries(props: RobotSettingsProps): SettingEntry[] {
  const { settings, t } = props;
  const row = idleRow(props);
  const entries: SettingEntry[] = [];
  const frequency = settings?.mopExtend === true ? settings.mopExtendFrequency : undefined;
  if (frequency != null)
    entries.push({
      group: 'edges',
      id: 'mopExtendFrequency',
      keys: ['mopExtendFrequency', 'mopExtendFrequencyHint'],
      whenIdle: true,
      content: (
        <LevelRow
          {...row}
          id="mop-extend-frequency"
          icon={Waves}
          label="mopExtendFrequency"
          hint="mopExtendFrequencyHint"
          current={frequency}
          options={mopExtendFrequencies}
          optionLabel={value => t(levelNames.mopExtendFrequency[value])}
          change={value => ({ kind: 'mopExtendFrequency', value })}
        />
      ),
    });
  const swing = settings?.mopExtend == null && settings?.mopExtendFrequency == null ? settings?.mopPadSwing : undefined;
  if (swing != null)
    entries.push({
      group: 'edges',
      id: 'mopPadSwing',
      keys: ['mopPadSwing', 'mopPadSwingHint'],
      whenIdle: true,
      content: (
        <LevelRow
          {...row}
          id="mop-pad-swing"
          icon={Waves}
          label="mopPadSwing"
          hint="mopPadSwingHint"
          current={swing}
          options={mopPadSwingModes}
          optionLabel={value => t(levelNames.mopPadSwing[value])}
          change={value => ({ kind: 'mopPadSwing', value })}
        />
      ),
    });
  return entries;
}

/** Cleaning again after a first pass. It needs a saved map. */
function secondCleaningEntries(props: RobotSettingsProps): SettingEntry[] {
  const { settings, savedMapReady, t } = props;
  const row = idleRow(props);
  const entries = (['autoRecleaning', 'autoRewashing'] as const).flatMap((key): SettingEntry[] => {
    const current = settings?.[key];
    if (current == null) return [];
    const hint = key === 'autoRecleaning' ? 'autoRecleaningHint' : 'autoRewashingHint';
    return [
      {
        group: 'smart',
        id: key,
        keys: [key, hint],
        whenIdle: true,
        content: (
          <LevelRow
            {...row}
            disabled={row.disabled || !savedMapReady}
            id={`robot-${key}`}
            icon={key === 'autoRecleaning' ? RotateCw : Waves}
            label={key}
            hint={hint}
            current={current}
            options={secondCleaningModes}
            optionLabel={value => t(levelNames.autoRecleaning[value])}
            change={value => ({ kind: key, value })}
          />
        ),
      },
    ];
  });
  if (entries.length > 0 && !savedMapReady)
    entries.push({
      group: 'smart',
      id: 'mapRequired',
      keys: [],
      whenIdle: false,
      content: <p className="info-copy">{t('secondCleaningMapRequired')}</p>,
    });
  return entries;
}

/** Everything the robot reports as a setting, in the order it is shown inside each group. */
export const settingEntries = (props: RobotSettingsProps): SettingEntry[] => [
  ...moppingEntries(props),
  ...quietEntries(props),
  ...carpetEntries(props),
  ...switchEntries(props),
  ...emptyingEntries(props),
  ...edgeEntries(props),
  ...secondCleaningEntries(props),
];
