import { Wind } from 'lucide-react';
import type { Snapshot } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';

/** The pads are drying in the station. A percentage is shown only when the robot reported one for this cycle. */
export function DryingProgress({ snapshot, t }: { snapshot: Snapshot; t: (key: TextKey) => string }) {
  if (snapshot.stationStatus !== 'stationDrying') return null;
  const percent = snapshot.dryingProgress ?? undefined;
  return (
    <section className="cleaning-progress drying-progress" aria-label={t('stationDrying')}>
      <div className="cleaning-ring" aria-hidden="true">
        <svg viewBox="0 0 64 64">
          <circle className="cleaning-ring-track" cx="32" cy="32" r="27" />
          {percent !== undefined && percent > 0 && (
            <circle
              className="cleaning-ring-value"
              cx="32"
              cy="32"
              r="27"
              pathLength="100"
              strokeDasharray={`${percent} 100`}
            />
          )}
        </svg>
        {percent === undefined ? (
          <Wind size={23} />
        ) : (
          <bdi>
            {percent}
            <small>%</small>
          </bdi>
        )}
      </div>
      <div className="cleaning-progress-main">
        <span className="cleaning-progress-label">{t('station')}</span>
        <strong>{t('stationDrying')}</strong>
        {percent === undefined && <span className="cleaning-progress-stage">{t('cleaningPercentPending')}</span>}
      </div>
      <div
        className="drying-bar"
        role="progressbar"
        aria-label={t('dryingProgress')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <i style={{ width: `${percent ?? 0}%` }} />
      </div>
    </section>
  );
}
