import { Settings2 } from 'lucide-react';
import { SettingGroupList, SettingsToolbar } from './settings/SettingGroups';
import { settingEntries } from './settings/settingEntries';
import type { RobotSettingsProps, SettingEntry } from './settings/types';
import { useSettingGroups } from './settings/useSettingGroups';
import { useVolumeDraft, VolumeRow } from './settings/VolumeRow';

export function RobotSettings(props: RobotSettingsProps) {
  const { settings, disabled, idle, t, save } = props;
  // Kept here, so a volume that was chosen and not yet saved outlives a report without one.
  const { volume, ...draft } = useVolumeDraft(settings?.volume);
  const volumeEntries: SettingEntry[] =
    volume == null
      ? []
      : [
          {
            group: 'general',
            id: 'volume',
            keys: ['volume', 'volumeHint'],
            whenIdle: false,
            content: <VolumeRow volume={volume} {...draft} disabled={disabled} t={t} save={save} />,
          },
        ];
  const entries = [...volumeEntries, ...settingEntries(props)];
  const groups = useSettingGroups(entries, t);
  const { available, visible, searching } = groups;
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
          <SettingsToolbar groups={groups} t={t} />
          <p className="robot-settings-search-status" role="status">
            {searching
              ? visible.length
                ? `${t('settingsMatchingGroups')} ${visible.length}`
                : t('settingsNoMatches')
              : t('settingsGroupGuide')}
          </p>
          <SettingGroupList groups={groups} t={t} />
        </>
      )}
      {!idle && entries.some(entry => entry.whenIdle) && <p className="info-copy">{t('settingsWhenIdle')}</p>}
    </section>
  );
}
