import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Clock,
  ChevronDown,
  LockKeyhole,
  RotateCw,
  Settings2,
  SlidersHorizontal,
  Volume2,
  Waves,
  Wind,
  Search,
  X,
} from 'lucide-react';
import {
  isClockTime,
  observedDndTaskList,
  dndPolicyAvailable,
  type ChargingWindow,
  type DndSchedule,
  type DndTaskList,
  mopPressures,
  mopTemperatures,
  batteryChargeLimits,
  waterTemperatures,
  mopWashLevels,
  carpetStrategies,
  carpetSensitivityLevels,
  mopExtendFrequencies,
  mopPadSwingModes,
  secondCleaningModes,
  type Receipt,
  type DeviceSetting,
  type DeviceSettings,
} from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { robotSettingGroups, matchesSettingGroup, type RobotSettingGroupId } from './robotSettingsGroups';

const switches = [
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

function DailySchedule({
  current,
  disabled,
  t,
  save,
  dnd = false,
  task,
  createRevision,
  cancelCreate,
}: {
  current: ChargingWindow;
  disabled: boolean;
  dnd?: boolean;
  task?: { id: number; weekdays: number; revision: string };
  createRevision?: string;
  cancelCreate?: () => void;
  t: (key: TextKey) => string;
  save: (setting: DeviceSetting) => Promise<Receipt | undefined>;
}) {
  const [draft, setDraft] = useState<ChargingWindow>({
    enabled: current.enabled,
    start: current.start,
    end: current.end,
  });
  const creating = createRevision != null;
  const quiet = dnd || task != null || creating;
  const dirty =
    creating || draft.enabled !== current.enabled || draft.start !== current.start || draft.end !== current.end;
  const valid =
    isClockTime(draft.start) && isClockTime(draft.end) && ((!draft.enabled && !creating) || draft.start !== draft.end);
  function submit() {
    if (!dirty || !valid || disabled) return;
    if (createRevision != null) {
      void save({ kind: 'dndTaskAdd', value: { revision: createRevision, window: draft } }).then(receipt => {
        if (receipt?.status === 'verified') cancelCreate?.();
      });
    } else if (task) void save({ kind: 'dndTaskEdit', value: { id: task.id, revision: task.revision, window: draft } });
    else void save({ kind: quiet ? 'dndTaskWindow' : 'offPeakCharging', value: draft });
  }
  return (
    <div
      className="robot-setting-row charging-row"
      role={task || creating ? 'group' : undefined}
      aria-label={task ? `${t('dndExistingTask')} ${task.id}` : creating ? t('dndNewTask') : undefined}
    >
      <span className="small-icon">
        <Clock size={17} />
      </span>
      <div>
        {task ? (
          <>
            <strong>
              {t('dndExistingTask')} <bdi>{task.id}</bdi>
            </strong>
            <small>{t(task.weekdays === 127 ? 'dndTaskDaily' : 'dndTaskRepeatPreserved')}</small>
          </>
        ) : creating ? (
          <>
            <strong>{t('dndNewTask')}</strong>
            <small>{t('dndTaskDaily')}</small>
          </>
        ) : (
          <>
            <strong>{t(quiet ? 'dndSchedule' : 'offPeakCharging')}</strong>
            <small>{t(quiet ? 'dndScheduleHint' : 'offPeakChargingHint')}</small>
          </>
        )}
      </div>
      <button
        type="button"
        role="switch"
        className="settings-switch"
        aria-label={t(quiet ? 'dndEnabled' : 'chargingEnabled')}
        aria-checked={draft.enabled}
        disabled={disabled}
        onClick={() => setDraft(value => ({ ...value, enabled: !value.enabled }))}
      >
        <span />
      </button>
      <div className="charging-controls">
        <label>
          {t(quiet ? 'dndStart' : 'chargingStart')}
          <input
            type="time"
            dir="ltr"
            value={draft.start}
            disabled={disabled}
            onChange={event => setDraft(value => ({ ...value, start: event.target.value }))}
          />
        </label>
        <label>
          {t(quiet ? 'dndEnd' : 'chargingEnd')}
          <input
            type="time"
            dir="ltr"
            value={draft.end}
            disabled={disabled}
            onChange={event => setDraft(value => ({ ...value, end: event.target.value }))}
          />
        </label>
        <button type="button" className="secondary-button" disabled={disabled || !dirty || !valid} onClick={submit}>
          {t(creating ? 'dndAddTask' : quiet ? 'saveDndSchedule' : 'saveChargingSchedule')}
        </button>
        {creating && (
          <button type="button" className="secondary-button" disabled={disabled} onClick={cancelCreate}>
            {t('cancelEdit')}
          </button>
        )}
        {dirty && <small>{t('chargingUnsaved')}</small>}
        {!valid && <small role="status">{t('chargingInvalid')}</small>}
        {valid && draft.enabled && draft.start > draft.end && (
          <small>{t(quiet ? 'dndOvernight' : 'chargingOvernight')}</small>
        )}
      </div>
    </div>
  );
}

function QuietWindows({
  list,
  disabled,
  t,
  save,
}: {
  list: DndTaskList;
  disabled: boolean;
  t: (key: TextKey) => string;
  save: (setting: DeviceSetting) => Promise<Receipt | undefined>;
}) {
  // Parent keys this component by the complete device list revision. A new
  // observation discards both unsaved edits and pending delete confirmation.
  const [creating, setCreating] = useState(false);
  const [deleteId, setDeleteId] = useState<number>();
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const locked = disabled || saving;
  async function write(setting: DeviceSetting) {
    if (locked || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      return await save(setting);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }
  return (
    <>
      <h3>{t('dndSchedule')}</h3>
      <p className="info-copy">{t('dndTaskListHint')}</p>
      {list.tasks.length === 0 && <p className="info-copy">{t('dndNoTasks')}</p>}
      {list.tasks.map(task => (
        <Fragment key={task.id}>
          <DailySchedule
            current={task}
            task={{ id: task.id, weekdays: task.weekdays, revision: list.revision }}
            disabled={locked || deleteId != null || creating}
            t={t}
            save={write}
          />
          {list.managementSupported === true &&
            (deleteId === task.id ? (
              <div className="dnd-task-actions" role="group" aria-label={`${t('dndDeleteTask')} ${task.id}`}>
                <p>
                  {t('dndDeleteConfirm')} <bdi>{task.id}</bdi>
                </p>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={locked}
                  onClick={() => setDeleteId(undefined)}
                >
                  {t('cancelEdit')}
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={locked}
                  onClick={() => {
                    void write({ kind: 'dndTaskDelete', value: { id: task.id, revision: list.revision } }).then(() =>
                      setDeleteId(undefined),
                    );
                  }}
                >
                  {t('dndConfirmDelete')}
                </button>
              </div>
            ) : (
              <div className="dnd-task-actions">
                <button
                  type="button"
                  className="secondary-button"
                  disabled={locked || deleteId != null || creating}
                  aria-label={`${t('dndDeleteTask')} ${task.id}`}
                  onClick={() => setDeleteId(task.id)}
                >
                  {t('dndDeleteTask')}
                </button>
              </div>
            ))}
        </Fragment>
      ))}
      {list.managementSupported === true &&
        (creating ? (
          <DailySchedule
            current={{ enabled: true, start: '22:00', end: '08:00' }}
            createRevision={list.revision}
            cancelCreate={() => setCreating(false)}
            disabled={locked}
            t={t}
            save={write}
          />
        ) : (
          <div className="dnd-task-actions">
            <button
              type="button"
              className="secondary-button"
              disabled={
                locked ||
                deleteId != null ||
                list.tasks.length >= 128 ||
                list.tasks.some(task => task.id === 0xffffffff)
              }
              onClick={() => setCreating(true)}
            >
              {t('dndNewTask')}
            </button>
          </div>
        ))}
    </>
  );
}

function LegacyDnd({
  current,
  disabled,
  t,
  save,
}: {
  current: DndSchedule;
  disabled: boolean;
  t: (key: TextKey) => string;
  save: (setting: DeviceSetting) => Promise<Receipt | undefined>;
}) {
  const [start, setStart] = useState(current.start);
  const [end, setEnd] = useState(current.end);
  useEffect(() => setStart(current.start), [current.start]);
  useEffect(() => setEnd(current.end), [current.end]);
  const validStart = isClockTime(start) && (!current.enabled || start !== current.end);
  const validEnd = isClockTime(end) && (!current.enabled || end !== current.start);
  return (
    <div className="robot-setting-row charging-row">
      <span className="small-icon">
        <Clock size={17} />
      </span>
      <div>
        <strong>{t('dndSchedule')}</strong>
        <small>{t('dndLegacyHint')}</small>
      </div>
      <button
        type="button"
        role="switch"
        className="settings-switch"
        aria-label={t('dndEnabled')}
        aria-checked={current.enabled}
        disabled={disabled || (!current.enabled && current.start === current.end)}
        onClick={() => void save({ kind: 'dndEnabled', value: !current.enabled })}
      >
        <span />
      </button>
      <div className="charging-controls legacy-dnd-controls">
        <label>
          {t('dndStart')}
          <input
            type="time"
            dir="ltr"
            value={start}
            disabled={disabled}
            onChange={event => setStart(event.target.value)}
          />
        </label>
        <label>
          {t('dndEnd')}
          <input type="time" dir="ltr" value={end} disabled={disabled} onChange={event => setEnd(event.target.value)} />
        </label>
        <button
          type="button"
          className="secondary-button"
          disabled={disabled || !validStart || start === current.start}
          onClick={() => {
            if (validStart && start !== current.start) void save({ kind: 'dndStart', value: start });
          }}
        >
          {t('saveDndStart')}
        </button>
        <button
          type="button"
          className="secondary-button"
          disabled={disabled || !validEnd || end === current.end}
          onClick={() => {
            if (validEnd && end !== current.end) void save({ kind: 'dndEnd', value: end });
          }}
        >
          {t('saveDndEnd')}
        </button>
        {(start !== current.start || end !== current.end) && <small>{t('chargingUnsaved')}</small>}
        {(!validStart || !validEnd) && <small role="status">{t('chargingInvalid')}</small>}
        {current.enabled && current.start > current.end && <small>{t('dndOvernight')}</small>}
      </div>
    </div>
  );
}

export function RobotSettings({
  settings,
  disabled,
  idle,
  savedMapReady,
  t,
  save,
}: {
  settings?: DeviceSettings;
  disabled: boolean;
  idle: boolean;
  savedMapReady: boolean;
  t: (key: TextKey) => string;
  save: (setting: DeviceSetting) => Promise<Receipt | undefined>;
}) {
  const [volumeDraft, setVolumeDraft] = useState<number>();
  const rows = switches.filter(
    ([key]) =>
      settings?.[key] != null &&
      (!key.startsWith('dnd') || dndPolicyAvailable(settings)) &&
      (key !== 'intensiveCarpet' || settings?.carpetStrategy !== 'avoid') &&
      (key !== 'smartMopWashing' || settings?.selfClean === true) &&
      ((key !== 'hotWashing' && key !== 'ultraCleanMode') ||
        (settings?.selfClean === true && settings.smartMopWashing == null && settings.waterTemperature == null)),
  );
  const dryingTime =
    settings?.autoDry === true && settings.smartDrying !== true && settings.silentDrying !== true
      ? settings.dryingTime
      : undefined;
  const temperature =
    settings?.selfClean === true && settings.smartMopWashing === false ? settings.waterTemperature : undefined;
  const washLevel =
    settings?.selfClean === true &&
    settings.smartMopWashing == null &&
    settings.waterTemperature == null &&
    settings.ultraCleanMode !== true
      ? settings.mopWashLevel
      : undefined;
  const strategy = settings?.carpetStrategy;
  const mountingLocked = strategy === 'removeMop';
  const sensitivity = settings?.carpetBoost === true ? settings.carpetSensitivity : undefined;
  const frequency = settings?.mopExtend === true ? settings.mopExtendFrequency : undefined;
  const swing = settings?.mopExtend == null && settings?.mopExtendFrequency == null ? settings?.mopPadSwing : undefined;
  const secondCleaningRows = (['autoRecleaning', 'autoRewashing'] as const).filter(key => settings?.[key] != null);
  const charging = settings?.offPeakCharging;
  const dndList = observedDndTaskList(settings);
  const dnd = dndList == null ? settings?.dndSchedule : undefined;
  const volume = volumeDraft ?? settings?.volume;
  const dirtyVolume = volumeDraft != null && volumeDraft !== settings?.volume;
  useEffect(() => {
    if (volumeDraft != null && volumeDraft === settings?.volume) setVolumeDraft(undefined);
  }, [volumeDraft, settings?.volume]);
  const [expanded, setExpanded] = useState<ReadonlySet<RobotSettingGroupId>>();
  const [query, setQuery] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const [searchExpanded, setSearchExpanded] = useState<ReadonlySet<RobotSettingGroupId>>();
  // Each entry owns its placement and its searchable labels. The capability
  // predicates above still decide whether controls exist; group UI never grants
  // a capability or changes a command's payload/disabled state.
  const entries: { group: RobotSettingGroupId; id: string; keys: readonly TextKey[]; content: ReactNode }[] = [];
  function add(group: RobotSettingGroupId, id: string, keys: readonly TextKey[], content: ReactNode) {
    entries.push({ group, id, keys, content });
  }
  if (volume != null)
    add(
      'general',
      'volume',
      ['volume', 'volumeHint'],
      <div className="robot-setting-row volume-row">
        <span className="small-icon">
          <Volume2 size={17} />
        </span>
        <label htmlFor="robot-volume">
          <strong>{t('volume')}</strong>
          <small>{t('volumeHint')}</small>
        </label>
        <div className="volume-controls">
          <input
            id="robot-volume"
            type="range"
            min="0"
            max="100"
            step="1"
            value={volume}
            dir="ltr"
            disabled={disabled}
            onChange={event => setVolumeDraft(Number(event.target.value))}
          />
          <output htmlFor="robot-volume" dir="ltr">
            {volume}%
          </output>
          <button
            type="button"
            className="secondary-button"
            disabled={disabled || !dirtyVolume}
            onClick={() => {
              if (dirtyVolume) void save({ kind: 'volume', value: volumeDraft });
            }}
          >
            {t('saveSetting')}
          </button>
        </div>
      </div>,
    );
  // Use a shared selector for independently reported, enumerated levels.
  function addLevel<T extends string | number>(
    group: RobotSettingGroupId,
    id: string,
    label: TextKey,
    hint: TextKey,
    current: T | null | undefined,
    options: readonly T[],
    optionLabel: (value: T) => string,
    change: (value: T) => DeviceSetting,
  ) {
    if (current == null || !options.includes(current)) return;
    add(
      group,
      id,
      [label, hint],
      <div className="robot-setting-row">
        <span className="small-icon">
          <SlidersHorizontal size={17} />
        </span>
        <label htmlFor={id}>
          <strong>{t(label)}</strong>
          <small>{t(hint)}</small>
        </label>
        <span className="small-select">
          <select
            id={id}
            aria-label={t(label)}
            value={current}
            disabled={disabled || !idle}
            onChange={event => {
              const value = options.find(option => String(option) === event.target.value);
              if (value !== undefined && value !== current) void save(change(value));
            }}
          >
            {options.map(value => (
              <option key={value} value={value}>
                {optionLabel(value)}
              </option>
            ))}
          </select>
          <ChevronDown size={12} />
        </span>
      </div>,
    );
  }
  addLevel(
    'cleaning',
    'mop-pressure',
    'mopPressure',
    'mopPressureHint',
    settings?.mopPressure,
    mopPressures,
    value => t(value === 'light' ? 'mopPressureLight' : 'mopPressureNormal'),
    value => ({ kind: 'mopPressure', value }),
  );
  addLevel(
    'cleaning',
    'mop-temperature',
    'mopTemperature',
    'mopTemperatureHint',
    settings?.mopTemperature,
    mopTemperatures,
    value => t(value === 'warm' ? 'mopTemperatureWarm' : 'mopTemperatureNormal'),
    value => ({ kind: 'mopTemperature', value }),
  );
  addLevel(
    'quiet',
    'battery-charge-limit',
    'batteryChargeLimit',
    'batteryChargeLimitHint',
    settings?.batteryChargeLimit,
    batteryChargeLimits,
    value => `${value}%`,
    value => ({ kind: 'batteryChargeLimit', value }),
  );
  if (charging != null)
    add(
      'quiet',
      'charging',
      ['offPeakCharging', 'offPeakChargingHint'],
      <DailySchedule
        key={`${charging.enabled}/${charging.start}/${charging.end}`}
        current={charging}
        disabled={disabled || !idle}
        t={t}
        save={save}
      />,
    );
  if (dnd == null && dndList == null && settings?.dndReadUnavailable === true)
    add(
      'quiet',
      'dndUnavailable',
      ['dndSchedule', 'dndReadUnavailable'],
      <div className="info-copy">
        <strong>{t('dndSchedule')}</strong>
        <p>{t('dndReadUnavailable')}</p>
      </div>,
    );
  if (dnd != null)
    add(
      'quiet',
      'dnd',
      ['dndSchedule', 'dndScheduleHint'],
      dnd.source === 'task' ? (
        <DailySchedule
          key={`dnd/${dnd.enabled}/${dnd.start}/${dnd.end}`}
          current={dnd}
          dnd
          disabled={disabled || !idle}
          t={t}
          save={save}
        />
      ) : (
        <LegacyDnd key="dnd-legacy" current={dnd} disabled={disabled || !idle} t={t} save={save} />
      ),
    );
  if (dndList != null)
    add(
      'quiet',
      'dndList',
      [
        'dndSchedule',
        'dndTaskListHint',
        ...(dndList.managementSupported === true ? (['dndNewTask', 'dndDeleteTask'] as const) : []),
      ],
      <QuietWindows key={dndList.revision} list={dndList} disabled={disabled || !idle} t={t} save={save} />,
    );
  if (strategy != null)
    add(
      'carpet',
      'carpetStrategy',
      ['carpetStrategy', 'carpetStrategyHint'],
      <div className="robot-setting-row">
        <span className="small-icon">
          <SlidersHorizontal size={17} />
        </span>
        <label htmlFor="carpet-strategy">
          <strong>{t('carpetStrategy')}</strong>
          <small>{t('carpetStrategyHint')}</small>
        </label>
        <span className="small-select">
          <select
            id="carpet-strategy"
            aria-label={t('carpetStrategy')}
            value={strategy}
            disabled={disabled || !idle}
            onChange={event => {
              const value = carpetStrategies.find(option => option === event.target.value);
              if (value && value !== strategy && (value !== 'removeMop' || settings?.autoMountMop === true))
                void save({ kind: 'carpetStrategy', value });
            }}
          >
            {carpetStrategies
              .filter(value => value !== 'removeMop' || settings?.autoMountMop === true || strategy === value)
              .map(value => (
                <option key={value} value={value} disabled={value === 'removeMop' && settings?.autoMountMop !== true}>
                  {t(
                    value === 'avoid'
                      ? 'carpetStrategyAvoid'
                      : value === 'adaptive'
                        ? 'carpetStrategyAdaptive'
                        : 'carpetStrategyRemoveMop',
                  )}
                </option>
              ))}
          </select>
          <ChevronDown size={12} />
        </span>
      </div>,
    );
  rows.forEach(([key, hint, Icon, group]) => {
    const splitDetergent = key === 'autoAddDetergent' && settings?.moppingWithDetergent != null;
    const label: TextKey = splitDetergent ? 'mopWashingWithDetergent' : key;
    const detail: TextKey = splitDetergent ? 'mopWashingWithDetergentHint' : hint;
    const keys: TextKey[] = [key, hint, label, detail];
    if (key === 'autoDry' && dryingTime != null) keys.push('dryingTime', 'dryingTimeHint');
    if (key === 'selfClean' && settings?.washFrequency) keys.push('washFrequency', 'washFrequencyReadOnly');
    if (key === 'smartMopWashing' && temperature != null) keys.push('waterTemperature', 'waterTemperatureHint');
    if (key === 'selfClean' && washLevel != null) keys.push('mopWashLevel', 'mopWashLevelHint');
    if (key === 'carpetBoost' && sensitivity != null) keys.push('carpetSensitivity', 'carpetSensitivityHint');
    add(
      group,
      key,
      keys,
      <>
        <div className="robot-setting-row">
          <span className="small-icon">
            <Icon size={17} />
          </span>
          <div>
            <strong>{t(label)}</strong>
            <small>{t(detail)}</small>
          </div>
          <button
            type="button"
            className="settings-switch"
            role="switch"
            aria-label={t(label)}
            aria-checked={settings?.[key] === true}
            disabled={disabled || (key !== 'childLock' && !idle) || (key === 'autoMountMop' && mountingLocked)}
            onClick={() => void save({ kind: key, value: settings?.[key] !== true })}
          >
            <span />
          </button>
        </div>
        {key === 'autoDry' && dryingTime != null && (
          <div className="robot-setting-row">
            <span className="small-icon">
              <Wind size={17} />
            </span>
            <label htmlFor="drying-time">
              <strong>{t('dryingTime')}</strong>
              <small>{t('dryingTimeHint')}</small>
            </label>
            <span className="small-select">
              <select
                id="drying-time"
                value={dryingTime}
                aria-label={t('dryingTime')}
                disabled={disabled || !idle}
                onChange={event => {
                  const value = Number(event.target.value);
                  if ([2, 3, 4].includes(value) && value !== dryingTime) void save({ kind: 'dryingTime', value });
                }}
              >
                {[2, 3, 4].map(value => (
                  <option key={value} value={value}>
                    {value} {t('dryingHours')}
                  </option>
                ))}
              </select>
              <ChevronDown size={12} />
            </span>
          </div>
        )}
        {key === 'selfClean' && settings?.washFrequency && (
          <div className="robot-setting-row">
            <span className="small-icon">
              <Waves size={17} />
            </span>
            <div>
              <strong>{t('washFrequency')}</strong>
              <small>{t('washFrequencyReadOnly')}</small>
            </div>
            <span className="robot-setting-value">
              {settings.washFrequency.method === 'area'
                ? `${t('washFrequencyArea')} · ${settings.washFrequency.interval} ${t('washAreaUnit')}`
                : settings.washFrequency.method === 'time'
                  ? `${t('washFrequencyTime')} · ${settings.washFrequency.interval} ${t('washTimeUnit')}`
                  : t(settings.washFrequency.method === 'room' ? 'washFrequencyRoom' : 'washFrequencySmart')}
            </span>
          </div>
        )}
        {key === 'smartMopWashing' && temperature != null && (
          <div className="robot-setting-row">
            <span className="small-icon">
              <Waves size={17} />
            </span>
            <label htmlFor="wash-temperature">
              <strong>{t('waterTemperature')}</strong>
              <small>{t('waterTemperatureHint')}</small>
            </label>
            <span className="small-select">
              <select
                id="wash-temperature"
                value={temperature}
                aria-label={t('waterTemperature')}
                disabled={disabled || !idle}
                onChange={event => {
                  const value = waterTemperatures.find(option => option === event.target.value);
                  if (value && value !== temperature) void save({ kind: 'waterTemperature', value });
                }}
              >
                {waterTemperatures.map(value => (
                  <option key={value} value={value}>
                    {t(
                      value === 'normal'
                        ? 'washTemperatureNormal'
                        : value === 'mild'
                          ? 'washTemperatureMild'
                          : value === 'warm'
                            ? 'washTemperatureWarm'
                            : 'washTemperatureHot',
                    )}
                  </option>
                ))}
              </select>
              <ChevronDown size={12} />
            </span>
          </div>
        )}
        {key === 'selfClean' && washLevel != null && (
          <div className="robot-setting-row">
            <span className="small-icon">
              <Waves size={17} />
            </span>
            <label htmlFor="mop-wash-level">
              <strong>{t('mopWashLevel')}</strong>
              <small>{t('mopWashLevelHint')}</small>
            </label>
            <span className="small-select">
              <select
                id="mop-wash-level"
                value={washLevel}
                aria-label={t('mopWashLevel')}
                disabled={disabled || !idle}
                onChange={event => {
                  const value = mopWashLevels.find(option => option === event.target.value);
                  if (value && value !== washLevel) void save({ kind: 'mopWashLevel', value });
                }}
              >
                {mopWashLevels.map(value => (
                  <option key={value} value={value}>
                    {t(
                      value === 'waterSaving'
                        ? 'mopWashWaterSaving'
                        : value === 'daily'
                          ? 'mopWashDaily'
                          : 'mopWashDeep',
                    )}
                  </option>
                ))}
              </select>
              <ChevronDown size={12} />
            </span>
          </div>
        )}
        {key === 'autoMountMop' && mountingLocked && <p className="info-copy">{t('autoMountMopLocked')}</p>}
        {key === 'carpetBoost' && sensitivity != null && (
          <div className="robot-setting-row">
            <span className="small-icon">
              <SlidersHorizontal size={17} />
            </span>
            <label htmlFor="carpet-sensitivity">
              <strong>{t('carpetSensitivity')}</strong>
              <small>{t('carpetSensitivityHint')}</small>
            </label>
            <span className="small-select">
              <select
                id="carpet-sensitivity"
                aria-label={t('carpetSensitivity')}
                value={sensitivity}
                disabled={disabled || !idle}
                onChange={event => {
                  const value = carpetSensitivityLevels.find(option => option === event.target.value);
                  if (value && value !== sensitivity) void save({ kind: 'carpetSensitivity', value });
                }}
              >
                {carpetSensitivityLevels.map(value => (
                  <option key={value} value={value}>
                    {t(
                      value === 'low'
                        ? 'carpetSensitivityLow'
                        : value === 'medium'
                          ? 'carpetSensitivityMedium'
                          : 'carpetSensitivityHigh',
                    )}
                  </option>
                ))}
              </select>
              <ChevronDown size={12} />
            </span>
          </div>
        )}
      </>,
    );
  });
  if (frequency != null)
    add(
      'edges',
      'mopExtendFrequency',
      ['mopExtendFrequency', 'mopExtendFrequencyHint'],
      <div className="robot-setting-row">
        <span className="small-icon">
          <Waves size={17} />
        </span>
        <label htmlFor="mop-extend-frequency">
          <strong>{t('mopExtendFrequency')}</strong>
          <small>{t('mopExtendFrequencyHint')}</small>
        </label>
        <span className="small-select">
          <select
            id="mop-extend-frequency"
            aria-label={t('mopExtendFrequency')}
            value={frequency}
            disabled={disabled || !idle}
            onChange={event => {
              const value = mopExtendFrequencies.find(option => option === event.target.value);
              if (value && value !== frequency) void save({ kind: 'mopExtendFrequency', value });
            }}
          >
            {mopExtendFrequencies.map(value => (
              <option key={value} value={value}>
                {t(
                  value === 'standard'
                    ? 'mopExtendStandard'
                    : value === 'intelligent'
                      ? 'mopExtendIntelligent'
                      : 'mopExtendHigh',
                )}
              </option>
            ))}
          </select>
          <ChevronDown size={12} />
        </span>
      </div>,
    );
  if (swing != null)
    add(
      'edges',
      'mopPadSwing',
      ['mopPadSwing', 'mopPadSwingHint'],
      <div className="robot-setting-row">
        <span className="small-icon">
          <Waves size={17} />
        </span>
        <label htmlFor="mop-pad-swing">
          <strong>{t('mopPadSwing')}</strong>
          <small>{t('mopPadSwingHint')}</small>
        </label>
        <span className="small-select">
          <select
            id="mop-pad-swing"
            aria-label={t('mopPadSwing')}
            value={swing}
            disabled={disabled || !idle}
            onChange={event => {
              const value = mopPadSwingModes.find(option => option === event.target.value);
              if (value && value !== swing) void save({ kind: 'mopPadSwing', value });
            }}
          >
            {mopPadSwingModes.map(value => (
              <option key={value} value={value}>
                {t(
                  value === 'off'
                    ? 'mopSwingOff'
                    : value === 'auto'
                      ? 'mopSwingAuto'
                      : value === 'daily'
                        ? 'mopSwingDaily'
                        : 'mopSwingWeekly',
                )}
              </option>
            ))}
          </select>
          <ChevronDown size={12} />
        </span>
      </div>,
    );
  secondCleaningRows.forEach(key =>
    add(
      'smart',
      key,
      [key, key === 'autoRecleaning' ? 'autoRecleaningHint' : 'autoRewashingHint'],
      <div className="robot-setting-row" key={key}>
        <span className="small-icon">{key === 'autoRecleaning' ? <RotateCw size={17} /> : <Waves size={17} />}</span>
        <label htmlFor={`robot-${key}`}>
          <strong>{t(key)}</strong>
          <small>{t(key === 'autoRecleaning' ? 'autoRecleaningHint' : 'autoRewashingHint')}</small>
        </label>
        <span className="small-select">
          <select
            id={`robot-${key}`}
            aria-label={t(key)}
            value={settings?.[key] ?? ''}
            disabled={disabled || !idle || !savedMapReady}
            onChange={event => {
              const value = secondCleaningModes.find(option => option === event.target.value);
              if (value && value !== settings?.[key]) void save({ kind: key, value });
            }}
          >
            {secondCleaningModes.map(value => (
              <option key={value} value={value}>
                {t(
                  value === 'off'
                    ? 'secondCleaningOff'
                    : value === 'deepMode'
                      ? 'secondCleaningDeep'
                      : 'secondCleaningAll',
                )}
              </option>
            ))}
          </select>
          <ChevronDown size={12} />
        </span>
      </div>,
    ),
  );
  if (secondCleaningRows.length > 0 && !savedMapReady)
    add('smart', 'mapRequired', [], <p className="info-copy">{t('secondCleaningMapRequired')}</p>);
  const available = robotSettingGroups.flatMap(group => {
    const items = entries.filter(entry => entry.group === group.id);
    return items.length ? [{ ...group, items }] : [];
  });
  const searching = query.trim().length > 0;
  const visible = available.filter(group =>
    matchesSettingGroup(query, [t(group.title), t(group.hint), ...group.items.flatMap(item => item.keys.map(t))]),
  );
  // Search opens matching groups without altering the ordinary expansion state.
  // Keep every available group's subtree mounted when collapsed or filtered so
  // local drafts, revision keys and confirmation state retain their semantics.
  const open = searching
    ? (searchExpanded ?? new Set(visible.map(group => group.id)))
    : (expanded ?? new Set(available.slice(0, 1).map(group => group.id)));
  function changeOpen(next: ReadonlySet<RobotSettingGroupId>) {
    if (searching) setSearchExpanded(next);
    else setExpanded(next);
  }
  function changeQuery(value: string) {
    setQuery(value);
    setSearchExpanded(undefined);
  }
  function toggle(id: RobotSettingGroupId) {
    const next = new Set(open);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    changeOpen(next);
  }
  const groupIcons = {
    general: Settings2,
    cleaning: SlidersHorizontal,
    carpet: Wind,
    edges: RotateCw,
    smart: LockKeyhole,
    washing: Waves,
    drying: Wind,
    quiet: Clock,
  };
  return (
    <section className="panel detail robot-settings" aria-labelledby="robot-settings-heading">
      <div className="robot-settings-title">
        <span className="small-icon">
          <Settings2 size={18} />
        </span>
        <h2 id="robot-settings-heading">{t('robotSettings')}</h2>
      </div>
      {available.length === 0 ? (
        <p>{t('noSettings')}</p>
      ) : (
        <>
          <div className="robot-settings-toolbar">
            <div className="robot-settings-search">
              <Search size={17} aria-hidden="true" />
              <input
                ref={searchInput}
                type="text"
                aria-label={t('settingsSearch')}
                placeholder={t('settingsSearch')}
                value={query}
                onChange={event => changeQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Escape' && query) {
                    event.preventDefault();
                    changeQuery('');
                  }
                }}
              />
              {query && (
                <button
                  type="button"
                  className="robot-settings-clear"
                  aria-label={t('settingsSearchClear')}
                  onClick={() => {
                    changeQuery('');
                    searchInput.current?.focus();
                  }}
                >
                  <X size={16} />
                </button>
              )}
            </div>
            <div className="robot-settings-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={visible.every(group => open.has(group.id))}
                onClick={() => changeOpen(new Set([...open, ...visible.map(group => group.id)]))}
              >
                {t('settingsExpandAll')}
              </button>
              <button
                type="button"
                className="secondary-button"
                disabled={visible.every(group => !open.has(group.id))}
                onClick={() => changeOpen(new Set([...open].filter(id => !visible.some(group => group.id === id))))}
              >
                {t('settingsCollapseAll')}
              </button>
            </div>
          </div>
          <p className="robot-settings-search-status" role="status">
            {searching
              ? visible.length
                ? `${t('settingsMatchingGroups')} ${visible.length}`
                : t('settingsNoMatches')
              : t('settingsGroupGuide')}
          </p>
          <div className="robot-settings-groups">
            {available.map(group => {
              const Icon = groupIcons[group.id];
              const expanded = open.has(group.id);
              const bodyId = `robot-settings-${group.id}`;
              return (
                <section
                  className="robot-settings-group"
                  key={group.id}
                  data-settings-group={group.id}
                  hidden={!visible.some(item => item.id === group.id)}
                >
                  <h3 className="robot-settings-group-heading">
                    <button
                      type="button"
                      className="robot-settings-group-toggle"
                      aria-expanded={expanded}
                      aria-controls={bodyId}
                      aria-label={t(group.title)}
                      onClick={() => toggle(group.id)}
                    >
                      <span className="robot-settings-group-icon">
                        <Icon size={20} aria-hidden="true" />
                      </span>
                      <span className="robot-settings-group-copy">
                        <strong>{t(group.title)}</strong>
                        <small>{t(group.hint)}</small>
                      </span>
                      <ChevronDown className="robot-settings-chevron" size={17} aria-hidden="true" />
                    </button>
                  </h3>
                  <div className="robot-settings-group-body" id={bodyId} hidden={!expanded}>
                    {group.items.map(item => (
                      <Fragment key={item.id}>{item.content}</Fragment>
                    ))}
                  </div>
                </section>
              );
            })}
          </div>
        </>
      )}
      {!idle &&
        (dnd != null ||
          dndList != null ||
          charging != null ||
          temperature != null ||
          washLevel != null ||
          frequency != null ||
          swing != null ||
          sensitivity != null ||
          strategy != null ||
          secondCleaningRows.length > 0 ||
          rows.some(([key]) => key !== 'childLock')) && <p className="info-copy">{t('settingsWhenIdle')}</p>}
    </section>
  );
}
