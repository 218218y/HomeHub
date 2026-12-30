import { useEffect, useState } from 'react';
import { Droplet } from 'lucide-react';
import type { Command, Snapshot } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { Hint } from '../../../../../shared/ui/react/Hint';
import { SuctionIcon, suctionLabel } from './CleaningChoiceIcons';

export function CleaningLevels({
  snapshot,
  disabled,
  change,
  t,
}: {
  snapshot: Snapshot;
  disabled: boolean;
  change: (command: Command) => void;
  t: (key: TextKey) => string;
}) {
  const [wetnessDraft, setWetnessDraft] = useState<{ value: number; reported: number | null | undefined }>();
  useEffect(() => {
    setWetnessDraft(undefined);
  }, [snapshot.wetness, snapshot.cleaningJob, snapshot.cleaningScope]);
  const wetness = wetnessDraft?.reported === snapshot.wetness && wetnessDraft ? wetnessDraft.value : snapshot.wetness;
  const maximumActive = snapshot.maximumSuctionActive === true;
  const maximumAvailable =
    snapshot.maximumSuctionAvailable === true && snapshot.maximumSuctionActive != null && snapshot.mode === 'sweep';
  return (
    <div className="cleaning-levels">
      {snapshot.suctionLevels.length > 0 && (
        <div className="control-group">
          <h3>{t('suction')}</h3>
          <div
            className={`suction-choices${maximumAvailable || maximumActive ? ' suction-choices-extended' : ''}`}
            role="group"
            aria-label={t('suction')}
          >
            {snapshot.suctionLevels.map(level => {
              const label = suctionLabel(level, snapshot.suctionLevels);
              return (
                <button
                  type="button"
                  key={level}
                  disabled={disabled}
                  aria-pressed={!maximumActive && snapshot.suction === level}
                  onClick={() => {
                    if (maximumActive || snapshot.suction !== level) change({ kind: 'suction', value: level });
                  }}
                >
                  <span>
                    <SuctionIcon value={level} />
                  </span>
                  {t(label)}
                </button>
              );
            })}
            {(maximumAvailable || maximumActive) && (
              <Hint text={t('maximumSuctionHint')}>
                {described => (
                  <button
                    type="button"
                    {...described}
                    disabled={disabled || !maximumAvailable}
                    aria-pressed={maximumActive}
                    onClick={() => {
                      if (!maximumActive && maximumAvailable) change({ kind: 'suction', value: 'maximum' });
                    }}
                  >
                    <span>
                      <SuctionIcon value="max" />
                    </span>
                    {t('maximumSuction')}
                  </button>
                )}
              </Hint>
            )}
          </div>
          {maximumActive && <small className="info-copy">{t('maximumSuctionHint')}</small>}
        </div>
      )}
      {typeof snapshot.wetness === 'number' && wetness != null ? (
        <div className="control-group">
          <div className="wetness-header">
            <label htmlFor="mop-wetness">
              <Droplet size={15} aria-hidden="true" />
              {t('wetness')}
            </label>
            <output htmlFor="mop-wetness">{wetness}</output>
          </div>
          <div className="wetness-controls">
            <div>
              <Hint text={t('wetnessHint')}>
                {described => (
                  <input
                    {...described}
                    id="mop-wetness"
                    type="range"
                    min="1"
                    max="32"
                    value={wetness}
                    disabled={disabled}
                    onChange={event =>
                      setWetnessDraft({ value: Number(event.target.value), reported: snapshot.wetness })
                    }
                  />
                )}
              </Hint>
              <div className="wetness-scale" aria-hidden="true">
                <span>{t('wetnessLow')}</span>
                <span>{t('wetnessMid')}</span>
                <span>{t('wetnessHigh')}</span>
              </div>
            </div>
            <button
              type="button"
              className="secondary-button"
              disabled={disabled || wetness === snapshot.wetness}
              onClick={() => {
                change({ kind: 'wetness', value: wetness });
                setWetnessDraft(undefined);
              }}
            >
              {t('saveSetting')}
            </button>
          </div>
        </div>
      ) : (
        snapshot.water && (
          <div className="control-group">
            <h3>{t('water')}</h3>
            <div className="segments" role="group" aria-label={t('water')}>
              {(['low', 'medium', 'high'] as const).map(value => (
                <button
                  type="button"
                  key={value}
                  aria-pressed={snapshot.water === value}
                  disabled={disabled || (snapshot.waterLevels != null && !snapshot.waterLevels.includes(value))}
                  onClick={() => {
                    if (snapshot.water !== value) change({ kind: 'water', value });
                  }}
                >
                  {t(value)}
                </button>
              ))}
            </div>
          </div>
        )
      )}
    </div>
  );
}
