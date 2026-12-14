import { useEffect, useState } from 'react';
import { LockKeyhole, RotateCw, Settings2, SlidersHorizontal, Volume2, Waves, Wind } from 'lucide-react';
import type { Receipt, DeviceSetting, DeviceSettings } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';

const switches = [
  ['childLock', 'childLockHint', LockKeyhole],
  ['carpetBoost', 'carpetBoostHint', Wind],
  ['resumeCleaning', 'resumeCleaningHint', RotateCw],
  ['customizedCleaning', 'customizedCleaningHint', SlidersHorizontal],
  ['selfClean', 'selfCleanHint', Waves],
  ['autoDry', 'autoDryHint', Wind],
  ['mopExtend', 'mopExtendHint', Waves],
  ['sideReach', 'sideReachHint', RotateCw],
  ['collisionAvoidance', 'collisionAvoidanceHint', LockKeyhole],
  ['floorDirection', 'floorDirectionHint', SlidersHorizontal],
  ['intensiveCarpet', 'intensiveCarpetHint', Wind],
  ['gapCleaning', 'gapCleaningHint', Waves],
  ['mopUnderFurniture', 'mopUnderFurnitureHint', Waves],
  ['smartDrying', 'smartDryingHint', Wind],
] as const;

export function RobotSettings({ settings, disabled, idle, t, save }: {
  settings?: DeviceSettings; disabled: boolean; idle: boolean;
  t: (key: TextKey) => string; save: (setting: DeviceSetting) => Promise<Receipt | undefined>;
}) {
  const [volumeDraft, setVolumeDraft] = useState<number>();
  const rows = switches.filter(([key]) => settings?.[key] != null);
  const volume = volumeDraft ?? settings?.volume;
  const dirtyVolume = volumeDraft != null && volumeDraft !== settings?.volume;
  useEffect(() => {
    if (volumeDraft != null && volumeDraft === settings?.volume) setVolumeDraft(undefined);
  }, [volumeDraft, settings?.volume]);
  return <section className="panel detail robot-settings">
    <div className="robot-settings-title"><span className="small-icon"><Settings2 size={18}/></span><h2>{t('robotSettings')}</h2></div>
    {volume == null && rows.length === 0 && <p>{t('noSettings')}</p>}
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
    {rows.map(([key, hint, Icon]) =>
      <div className="robot-setting-row" key={key}>
        <span className="small-icon"><Icon size={17}/></span>
        <div><strong>{t(key)}</strong><small>{t(hint)}</small></div>
        <button type="button" className="settings-switch" role="switch" aria-label={t(key)} aria-checked={settings?.[key] === true}
          disabled={disabled || key !== 'childLock' && !idle} onClick={() => void save({ kind: key, value: settings?.[key] !== true })}>
          <span/>
        </button>
      </div>)}
    {!idle && rows.some(([key]) => key !== 'childLock') && <p className="info-copy">{t('settingsWhenIdle')}</p>}
  </section>;
}
