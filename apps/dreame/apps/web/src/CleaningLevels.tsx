import { useEffect, useState } from 'react';
import { Droplet, Fan, Gauge, Moon, Wind } from 'lucide-react';
import type { Command, Level, Snapshot } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';

const suctionIcons = { quiet: Moon, standard: Wind, strong: Fan, turbo: Gauge, max: Gauge };
const suctionLabel: Record<Level, TextKey> = { quiet: 'quiet', standard: 'standard', strong: 'suctionTurbo', turbo: 'max', max: 'max' };

export function CleaningLevels({ snapshot, disabled, change, t }: {
  snapshot: Snapshot; disabled: boolean; change: (command: Command) => void; t: (key: TextKey) => string;
}) {
  const [wetnessDraft, setWetnessDraft] = useState<{ value: number; reported: number | null | undefined }>();
  useEffect(() => { setWetnessDraft(undefined); }, [snapshot.wetness, snapshot.cleaningJob, snapshot.cleaningScope]);
  const wetness = wetnessDraft?.reported === snapshot.wetness && wetnessDraft
    ? wetnessDraft.value : snapshot.wetness;
  return <div className="cleaning-levels">
    {snapshot.suctionLevels.length > 0 && <div className="control-group">
      <h3>{t('suction')}</h3>
      <div className="suction-choices" role="group" aria-label={t('suction')}>
        {snapshot.suctionLevels.map(level => {
          const Icon = suctionIcons[level];
          const label = snapshot.suctionLevels.includes('max') && level === 'turbo' ? 'suctionTurbo' :
            snapshot.suctionLevels.includes('max') && level === 'strong' ? 'strong' : suctionLabel[level];
          return <button type="button" key={level} disabled={disabled} aria-pressed={snapshot.suction === level}
            onClick={() => { if (snapshot.suction !== level) change({ kind: 'suction', value: level }); }}>
            <span><Icon size={18} aria-hidden="true"/></span>{t(label)}
          </button>;
        })}
      </div>
    </div>}
    {typeof snapshot.wetness === 'number' && wetness != null ? <div className="control-group">
      <div className="wetness-header"><label htmlFor="mop-wetness"><Droplet size={15} aria-hidden="true"/>{t('wetness')}</label>
        <output htmlFor="mop-wetness">{wetness}</output></div>
      <div className="wetness-controls">
        <div><input id="mop-wetness" type="range" min="1" max="32" value={wetness} disabled={disabled}
          onChange={event => setWetnessDraft({ value: Number(event.target.value), reported: snapshot.wetness })}/>
          <div className="wetness-scale" aria-hidden="true"><span>{t('wetnessLow')}</span><span>{t('wetnessMid')}</span><span>{t('wetnessHigh')}</span></div>
        </div>
        <button type="button" className="secondary-button" disabled={disabled || wetness === snapshot.wetness}
          onClick={() => { change({ kind: 'wetness', value: wetness }); setWetnessDraft(undefined); }}>{t('saveSetting')}</button>
      </div>
    </div> : snapshot.water && <div className="control-group"><h3>{t('water')}</h3>
      <div className="segments" role="group" aria-label={t('water')}>
        {(['low', 'medium', 'high'] as const).map(value => <button type="button" key={value} aria-pressed={snapshot.water === value}
          disabled={disabled || (snapshot.waterLevels != null && !snapshot.waterLevels.includes(value))}
          onClick={() => { if (snapshot.water !== value) change({ kind: 'water', value }); }}>{t(value)}</button>)}
      </div>
    </div>}
  </div>;
}
