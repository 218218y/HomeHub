import { Fragment, useEffect, useState } from 'react';
import { Clock, ChevronDown, LockKeyhole, RotateCw, Settings2, SlidersHorizontal, Volume2, Waves, Wind } from 'lucide-react';
import { isClockTime, type ChargingWindow, type DndSchedule, waterTemperatures, mopWashLevels, carpetStrategies, carpetSensitivityLevels, mopExtendFrequencies, mopPadSwingModes, secondCleaningModes, type Receipt, type DeviceSetting, type DeviceSettings } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';

const switches = [
  ['autoMountMop', 'autoMountMopHint', RotateCw],
  ['childLock', 'childLockHint', LockKeyhole],
  ['carpetBoost', 'carpetBoostHint', Wind],
  ['cleanCarpetsFirst', 'cleanCarpetsFirstHint', SlidersHorizontal],
  ['sideBrushCarpetRotate', 'sideBrushCarpetRotateHint', RotateCw],
  ['resumeCleaning', 'resumeCleaningHint', RotateCw],
  ['customizedCleaning', 'customizedCleaningHint', SlidersHorizontal],
  ['selfClean', 'selfCleanHint', Waves],
  ['smartMopWashing', 'smartMopWashingHint', Waves],
  ['hotWashing', 'hotWashingHint', Waves],
  ['ultraCleanMode', 'ultraCleanModeHint', Waves],
  ['autoAddDetergent', 'autoAddDetergentHint', Waves],
  ['autoDry', 'autoDryHint', Wind],
  ['silentDrying', 'silentDryingHint', Wind],
  ['mopExtend', 'mopExtendHint', Waves],
  ['sideReach', 'sideReachHint', RotateCw],
  ['collisionAvoidance', 'collisionAvoidanceHint', LockKeyhole],
  ['stainAvoidance', 'stainAvoidanceHint', Waves],
  ['floorDirection', 'floorDirectionHint', SlidersHorizontal],
  ['intensiveCarpet', 'intensiveCarpetHint', Wind],
  ['gapCleaning', 'gapCleaningHint', Waves],
  ['mopUnderFurniture', 'mopUnderFurnitureHint', Waves],
  ['smartDrying', 'smartDryingHint', Wind],
  ['fillLight', 'fillLightHint', SlidersHorizontal],
  ['petFocusedCleaning', 'petFocusedCleaningHint', Wind],
  ['dndDisableResumeCleaning', 'dndDisableResumeCleaningHint', Clock],
  ['dndDisableAutoEmpty', 'dndDisableAutoEmptyHint', Clock],
  ['dndReduceVolume', 'dndReduceVolumeHint', Volume2],
] as const;

function DailySchedule({ current, disabled, t, save, dnd = false, task }: {
  current: ChargingWindow; disabled: boolean; dnd?: boolean;
  task?: { id: number; weekdays: number; revision: string }; t: (key: TextKey) => string;
  save: (setting: DeviceSetting) => Promise<Receipt | undefined>;
}) {
  const [draft, setDraft] = useState<ChargingWindow>({ enabled: current.enabled, start: current.start, end: current.end });
  const quiet = dnd || task != null;
  const dirty = draft.enabled !== current.enabled || draft.start !== current.start || draft.end !== current.end;
  const valid = isClockTime(draft.start) && isClockTime(draft.end) && (!draft.enabled || draft.start !== draft.end);
  function submit() {
    if (!dirty || !valid || disabled) return;
    if (task) void save({ kind: 'dndTaskEdit', value: { id: task.id, revision: task.revision, window: draft } });
    else void save({ kind: quiet ? 'dndTaskWindow' : 'offPeakCharging', value: draft });
  }
  return <div className="robot-setting-row charging-row" role={task ? 'group' : undefined}
    aria-label={task ? `${t('dndExistingTask')} ${task.id}` : undefined}>
    <span className="small-icon"><Clock size={17}/></span>
    <div>{task ? <><strong>{t('dndExistingTask')} <bdi>{task.id}</bdi></strong><small>{t(task.weekdays === 127 ? 'dndTaskDaily' : 'dndTaskRepeatPreserved')}</small></>
      : <><strong>{t(quiet ? 'dndSchedule' : 'offPeakCharging')}</strong><small>{t(quiet ? 'dndScheduleHint' : 'offPeakChargingHint')}</small></>}</div>
    <button type="button" role="switch" className="settings-switch" aria-label={t(quiet ? 'dndEnabled' : 'chargingEnabled')} aria-checked={draft.enabled}
      disabled={disabled} onClick={() => setDraft(value => ({ ...value, enabled: !value.enabled }))}><span/></button>
    <div className="charging-controls">
      <label>{t(quiet ? 'dndStart' : 'chargingStart')}<input type="time" dir="ltr" value={draft.start} disabled={disabled}
        onChange={event => setDraft(value => ({ ...value, start: event.target.value }))}/></label>
      <label>{t(quiet ? 'dndEnd' : 'chargingEnd')}<input type="time" dir="ltr" value={draft.end} disabled={disabled}
        onChange={event => setDraft(value => ({ ...value, end: event.target.value }))}/></label>
      <button type="button" className="secondary-button" disabled={disabled || !dirty || !valid}
        onClick={submit}>{t(quiet ? 'saveDndSchedule' : 'saveChargingSchedule')}</button>
      {dirty && <small>{t('chargingUnsaved')}</small>}
      {!valid && <small role="status">{t('chargingInvalid')}</small>}
      {valid && draft.enabled && draft.start > draft.end && <small>{t(quiet ? 'dndOvernight' : 'chargingOvernight')}</small>}
    </div>
  </div>;
}

function LegacyDnd({ current, disabled, t, save }: {
  current: DndSchedule; disabled: boolean; t: (key: TextKey) => string;
  save: (setting: DeviceSetting) => Promise<Receipt | undefined>;
}) {
  const [start, setStart] = useState(current.start);
  const [end, setEnd] = useState(current.end);
  useEffect(() => setStart(current.start), [current.start]);
  useEffect(() => setEnd(current.end), [current.end]);
  const validStart = isClockTime(start) && (!current.enabled || start !== current.end);
  const validEnd = isClockTime(end) && (!current.enabled || end !== current.start);
  return <div className="robot-setting-row charging-row">
    <span className="small-icon"><Clock size={17}/></span>
    <div><strong>{t('dndSchedule')}</strong><small>{t('dndLegacyHint')}</small></div>
    <button type="button" role="switch" className="settings-switch" aria-label={t('dndEnabled')} aria-checked={current.enabled}
      disabled={disabled || !current.enabled && current.start === current.end}
      onClick={() => void save({ kind: 'dndEnabled', value: !current.enabled })}><span/></button>
    <div className="charging-controls legacy-dnd-controls">
      <label>{t('dndStart')}<input type="time" dir="ltr" value={start} disabled={disabled} onChange={event => setStart(event.target.value)}/></label>
      <label>{t('dndEnd')}<input type="time" dir="ltr" value={end} disabled={disabled} onChange={event => setEnd(event.target.value)}/></label>
      <button type="button" className="secondary-button" disabled={disabled || !validStart || start === current.start}
        onClick={() => { if (validStart && start !== current.start) void save({ kind: 'dndStart', value: start }); }}>{t('saveDndStart')}</button>
      <button type="button" className="secondary-button" disabled={disabled || !validEnd || end === current.end}
        onClick={() => { if (validEnd && end !== current.end) void save({ kind: 'dndEnd', value: end }); }}>{t('saveDndEnd')}</button>
      {(start !== current.start || end !== current.end) && <small>{t('chargingUnsaved')}</small>}
      {(!validStart || !validEnd) && <small role="status">{t('chargingInvalid')}</small>}
      {current.enabled && current.start > current.end && <small>{t('dndOvernight')}</small>}
    </div>
  </div>;
}

export function RobotSettings({ settings, disabled, idle, savedMapReady, t, save }: {
  settings?: DeviceSettings; disabled: boolean; idle: boolean; savedMapReady: boolean;
  t: (key: TextKey) => string; save: (setting: DeviceSetting) => Promise<Receipt | undefined>;
}) {
  const [volumeDraft, setVolumeDraft] = useState<number>();
  const rows = switches.filter(([key]) => settings?.[key] != null
    && (!key.startsWith('dnd') || settings?.dndSchedule?.enabled === true)
    && (key !== 'intensiveCarpet' || settings?.carpetStrategy !== 'avoid')
    && (key !== 'smartMopWashing' || settings?.selfClean === true)
    && ((key !== 'hotWashing' && key !== 'ultraCleanMode') || (settings?.selfClean === true && settings.smartMopWashing == null && settings.waterTemperature == null)));
  const dryingTime = settings?.autoDry === true && settings.smartDrying !== true && settings.silentDrying !== true ? settings.dryingTime : undefined;
  const temperature = settings?.selfClean === true && settings.smartMopWashing === false ? settings.waterTemperature : undefined;
  const washLevel = settings?.selfClean === true && settings.smartMopWashing == null && settings.waterTemperature == null && settings.ultraCleanMode !== true ? settings.mopWashLevel : undefined;
  const strategy = settings?.carpetStrategy;
  const mountingLocked = strategy === 'removeMop';
  const sensitivity = settings?.carpetBoost === true ? settings.carpetSensitivity : undefined;
  const frequency = settings?.mopExtend === true ? settings.mopExtendFrequency : undefined;
  const swing = settings?.mopExtend == null && settings?.mopExtendFrequency == null ? settings?.mopPadSwing : undefined;
  const secondCleaningRows = (['autoRecleaning', 'autoRewashing'] as const).filter(key => settings?.[key] != null);
  const charging = settings?.offPeakCharging;
  const dndList = settings?.dndTaskList;
  const dnd = dndList == null ? settings?.dndSchedule : undefined;
  const volume = volumeDraft ?? settings?.volume;
  const dirtyVolume = volumeDraft != null && volumeDraft !== settings?.volume;
  useEffect(() => {
    if (volumeDraft != null && volumeDraft === settings?.volume) setVolumeDraft(undefined);
  }, [volumeDraft, settings?.volume]);
  return <section className="panel detail robot-settings">
    <div className="robot-settings-title"><span className="small-icon"><Settings2 size={18}/></span><h2>{t('robotSettings')}</h2></div>
    {dnd == null && dndList == null && charging == null && volume == null && swing == null && frequency == null && sensitivity == null && strategy == null && rows.length === 0 && secondCleaningRows.length === 0 && <p>{t('noSettings')}</p>}
    {volume != null && <div className="robot-setting-row volume-row">
      <span className="small-icon"><Volume2 size={17}/></span>
      <label htmlFor="robot-volume"><strong>{t('volume')}</strong><small>{t('volumeHint')}</small></label>
      <div className="volume-controls">
        <input id="robot-volume" type="range" min="0" max="100" step="1" value={volume} dir="ltr" disabled={disabled}
          onChange={event => setVolumeDraft(Number(event.target.value))}/>
        <output htmlFor="robot-volume" dir="ltr">{volume}%</output>
        <button type="button" className="secondary-button" disabled={disabled || !dirtyVolume}
          onClick={() => { if (dirtyVolume) void save({ kind: 'volume', value: volumeDraft }); }}>
          {t('saveSetting')}
        </button>
      </div>
    </div>}
    {charging != null && <DailySchedule key={`${charging.enabled}/${charging.start}/${charging.end}`} current={charging}
      disabled={disabled || !idle} t={t} save={save}/>}
    {dnd != null && (dnd.source === 'task'
      ? <DailySchedule key={`dnd/${dnd.enabled}/${dnd.start}/${dnd.end}`} current={dnd} dnd disabled={disabled || !idle} t={t} save={save}/>
      : <LegacyDnd key="dnd-legacy" current={dnd} disabled={disabled || !idle} t={t} save={save}/>)}
    {dndList != null && <>
      <h3>{t('dndSchedule')}</h3><p className="info-copy">{t('dndTaskListHint')}</p>
      {dndList.tasks.map(task => <DailySchedule key={`${dndList.revision}/${task.id}/${task.enabled}/${task.start}/${task.end}`} current={task} task={{ id: task.id, weekdays: task.weekdays, revision: dndList.revision }}
        disabled={disabled || !idle} t={t} save={save}/>)}
    </>}
    {strategy != null && <div className="robot-setting-row">
      <span className="small-icon"><SlidersHorizontal size={17}/></span>
      <label htmlFor="carpet-strategy"><strong>{t('carpetStrategy')}</strong><small>{t('carpetStrategyHint')}</small></label>
      <span className="small-select"><select id="carpet-strategy" aria-label={t('carpetStrategy')} value={strategy} disabled={disabled || !idle}
        onChange={event => {
          const value = carpetStrategies.find(option => option === event.target.value);
          if (value && value !== strategy && (value !== 'removeMop' || settings?.autoMountMop === true)) void save({ kind: 'carpetStrategy', value });
        }}>
        {carpetStrategies.filter(value => value !== 'removeMop' || settings?.autoMountMop === true || strategy === value).map(value =>
          <option key={value} value={value} disabled={value === 'removeMop' && settings?.autoMountMop !== true}>{t(value === 'avoid' ? 'carpetStrategyAvoid' : value === 'adaptive' ? 'carpetStrategyAdaptive' : 'carpetStrategyRemoveMop')}</option>)}
      </select><ChevronDown size={12}/></span>
    </div>}
    {rows.map(([key, hint, Icon]) =>
      <Fragment key={key}>
        <div className="robot-setting-row">
          <span className="small-icon"><Icon size={17}/></span>
          <div><strong>{t(key)}</strong><small>{t(hint)}</small></div>
          <button type="button" className="settings-switch" role="switch" aria-label={t(key)} aria-checked={settings?.[key] === true}
            disabled={disabled || key !== 'childLock' && !idle || key === 'autoMountMop' && mountingLocked} onClick={() => void save({ kind: key, value: settings?.[key] !== true })}>
            <span/>
          </button>
        </div>
        {key === 'autoDry' && dryingTime != null && <div className="robot-setting-row">
          <span className="small-icon"><Wind size={17}/></span>
          <label htmlFor="drying-time"><strong>{t('dryingTime')}</strong><small>{t('dryingTimeHint')}</small></label>
          <span className="small-select"><select id="drying-time" value={dryingTime} aria-label={t('dryingTime')} disabled={disabled || !idle}
            onChange={event => {
              const value = Number(event.target.value);
              if ([2, 3, 4].includes(value) && value !== dryingTime) void save({ kind: 'dryingTime', value });
            }}>
            {[2, 3, 4].map(value => <option key={value} value={value}>{value} {t('dryingHours')}</option>)}
          </select><ChevronDown size={12}/></span>
        </div>}
        {key === 'selfClean' && settings?.washFrequency && <div className="robot-setting-row">
          <span className="small-icon"><Waves size={17}/></span>
          <div><strong>{t('washFrequency')}</strong><small>{t('washFrequencyReadOnly')}</small></div>
          <span>{settings.washFrequency.method === 'area' ? `${t('washFrequencyArea')} · ${settings.washFrequency.interval} ${t('washAreaUnit')}`
            : settings.washFrequency.method === 'time' ? `${t('washFrequencyTime')} · ${settings.washFrequency.interval} ${t('washTimeUnit')}`
            : t(settings.washFrequency.method === 'room' ? 'washFrequencyRoom' : 'washFrequencySmart')}</span>
        </div>}
        {key === 'smartMopWashing' && temperature != null && <div className="robot-setting-row">
          <span className="small-icon"><Waves size={17}/></span>
          <label htmlFor="wash-temperature"><strong>{t('waterTemperature')}</strong><small>{t('waterTemperatureHint')}</small></label>
          <span className="small-select"><select id="wash-temperature" value={temperature} aria-label={t('waterTemperature')} disabled={disabled || !idle}
            onChange={event => {
              const value = waterTemperatures.find(option => option === event.target.value);
              if (value && value !== temperature) void save({ kind: 'waterTemperature', value });
            }}>
            {waterTemperatures.map(value => <option key={value} value={value}>{t(value === 'normal' ? 'washTemperatureNormal' : value === 'mild' ? 'washTemperatureMild' : value === 'warm' ? 'washTemperatureWarm' : 'washTemperatureHot')}</option>)}
          </select><ChevronDown size={12}/></span>
        </div>}
        {key === 'selfClean' && washLevel != null && <div className="robot-setting-row">
          <span className="small-icon"><Waves size={17}/></span>
          <label htmlFor="mop-wash-level"><strong>{t('mopWashLevel')}</strong><small>{t('mopWashLevelHint')}</small></label>
          <span className="small-select"><select id="mop-wash-level" value={washLevel} aria-label={t('mopWashLevel')} disabled={disabled || !idle}
            onChange={event => {
              const value = mopWashLevels.find(option => option === event.target.value);
              if (value && value !== washLevel) void save({ kind: 'mopWashLevel', value });
            }}>
            {mopWashLevels.map(value => <option key={value} value={value}>{t(value === 'waterSaving' ? 'mopWashWaterSaving' : value === 'daily' ? 'mopWashDaily' : 'mopWashDeep')}</option>)}
          </select><ChevronDown size={12}/></span>
        </div>}
        {key === 'autoMountMop' && mountingLocked && <p className="info-copy">{t('autoMountMopLocked')}</p>}
        {key === 'carpetBoost' && sensitivity != null && <div className="robot-setting-row">
          <span className="small-icon"><SlidersHorizontal size={17}/></span>
          <label htmlFor="carpet-sensitivity"><strong>{t('carpetSensitivity')}</strong><small>{t('carpetSensitivityHint')}</small></label>
          <span className="small-select"><select id="carpet-sensitivity" aria-label={t('carpetSensitivity')} value={sensitivity} disabled={disabled || !idle}
            onChange={event => {
              const value = carpetSensitivityLevels.find(option => option === event.target.value);
              if (value && value !== sensitivity) void save({ kind: 'carpetSensitivity', value });
            }}>
            {carpetSensitivityLevels.map(value => <option key={value} value={value}>{t(value === 'low' ? 'carpetSensitivityLow' : value === 'medium' ? 'carpetSensitivityMedium' : 'carpetSensitivityHigh')}</option>)}
          </select><ChevronDown size={12}/></span>
        </div>}
      </Fragment>)}
    {frequency != null && <div className="robot-setting-row">
      <span className="small-icon"><Waves size={17}/></span>
      <label htmlFor="mop-extend-frequency"><strong>{t('mopExtendFrequency')}</strong><small>{t('mopExtendFrequencyHint')}</small></label>
      <span className="small-select"><select id="mop-extend-frequency" aria-label={t('mopExtendFrequency')} value={frequency} disabled={disabled || !idle}
        onChange={event => {
          const value = mopExtendFrequencies.find(option => option === event.target.value);
          if (value && value !== frequency) void save({ kind: 'mopExtendFrequency', value });
        }}>
        {mopExtendFrequencies.map(value => <option key={value} value={value}>{t(value === 'standard' ? 'mopExtendStandard' : value === 'intelligent' ? 'mopExtendIntelligent' : 'mopExtendHigh')}</option>)}
      </select><ChevronDown size={12}/></span>
    </div>}
    {swing != null && <div className="robot-setting-row">
      <span className="small-icon"><Waves size={17}/></span>
      <label htmlFor="mop-pad-swing"><strong>{t('mopPadSwing')}</strong><small>{t('mopPadSwingHint')}</small></label>
      <span className="small-select"><select id="mop-pad-swing" aria-label={t('mopPadSwing')} value={swing} disabled={disabled || !idle}
        onChange={event => {
          const value = mopPadSwingModes.find(option => option === event.target.value);
          if (value && value !== swing) void save({ kind: 'mopPadSwing', value });
        }}>
        {mopPadSwingModes.map(value => <option key={value} value={value}>{t(value === 'off' ? 'mopSwingOff' : value === 'auto' ? 'mopSwingAuto' : value === 'daily' ? 'mopSwingDaily' : 'mopSwingWeekly')}</option>)}
      </select><ChevronDown size={12}/></span>
    </div>}
    {secondCleaningRows.map(key => <div className="robot-setting-row" key={key}>
      <span className="small-icon">{key === 'autoRecleaning' ? <RotateCw size={17}/> : <Waves size={17}/>}</span>
      <label htmlFor={`robot-${key}`}><strong>{t(key)}</strong><small>{t(key === 'autoRecleaning' ? 'autoRecleaningHint' : 'autoRewashingHint')}</small></label>
      <span className="small-select"><select id={`robot-${key}`} aria-label={t(key)} value={settings?.[key] ?? ''} disabled={disabled || !idle || !savedMapReady}
        onChange={event => {
          const value = secondCleaningModes.find(option => option === event.target.value);
          if (value && value !== settings?.[key]) void save({ kind: key, value });
        }}>
        {secondCleaningModes.map(value => <option key={value} value={value}>{t(value === 'off' ? 'secondCleaningOff' : value === 'deepMode' ? 'secondCleaningDeep' : 'secondCleaningAll')}</option>)}
      </select><ChevronDown size={12}/></span>
    </div>)}
    {secondCleaningRows.length > 0 && !savedMapReady && <p className="info-copy">{t('secondCleaningMapRequired')}</p>}
    {!idle && (dnd != null || dndList != null || charging != null || temperature != null || washLevel != null || frequency != null || swing != null || sensitivity != null || strategy != null || secondCleaningRows.length > 0 || rows.some(([key]) => key !== 'childLock')) && <p className="info-copy">{t('settingsWhenIdle')}</p>}
  </section>;
}
