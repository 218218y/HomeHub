import type { Snapshot } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';

/** Hours and minutes, as `1:05`; under an hour the minutes alone. */
export function dryingLeft(minutes: number, t: (key: TextKey) => string) {
  if (minutes < 1) return t('dryingEnding');
  if (minutes < 60) return t('dryingMinutesLeft').replace('{minutes}', String(minutes));
  const time = `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
  return t('dryingHoursLeft').replace('{time}', time);
}

/** Whether anything is known about how far the drying is. Without it the state above the map says all there is. */
export const dryingIsKnown = (snapshot: Snapshot) =>
  snapshot.stationStatus === 'stationDrying' && (snapshot.dryingEstimate ?? snapshot.dryingProgress ?? null) !== null;

/** How far the pads are dry, and about how long it still takes. */
export function DryingProgress({ snapshot, t }: { snapshot: Snapshot; t: (key: TextKey) => string }) {
  const reported = snapshot.dryingProgress ?? undefined;
  const percent = reported ?? snapshot.dryingEstimate?.percent;
  if (!dryingIsKnown(snapshot) || percent === undefined) return null;
  const estimated = reported === undefined;
  const left = snapshot.dryingEstimate?.minutesLeft;
  return (
    <section className="cleaning-progress drying-progress" aria-label={t('dryingProgress')}>
      <div className="cleaning-ring" aria-hidden="true">
        <svg viewBox="0 0 64 64">
          <circle className="cleaning-ring-track" cx="32" cy="32" r="27" />
          {percent > 0 && (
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
        <bdi data-estimated={estimated} title={estimated ? t('dryingEstimated') : undefined}>
          {estimated && '~'}
          {percent}
          <small>%</small>
        </bdi>
      </div>
      <div className="cleaning-progress-main">
        <strong>{t('dryingTitle')}</strong>
        {left !== undefined && <span className="cleaning-progress-stage">{dryingLeft(left, t)}</span>}
      </div>
      <div
        className="drying-bar"
        role="progressbar"
        aria-label={t('dryingProgress')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <i style={{ width: `${percent}%` }} />
      </div>
    </section>
  );
}
