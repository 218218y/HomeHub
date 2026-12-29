import { Check, Droplets, Sparkles, Wind } from 'lucide-react';
import type { FloorActivity, Snapshot } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { cleaningView } from './cleaningView';

function ActivityIcon({ value, size }: { value?: FloorActivity; size: number }) {
  const Icon = value === 'sweep' ? Wind : value === 'mop' ? Droplets : Sparkles;
  return <Icon size={size} aria-hidden="true" />;
}

export function CleaningProgress({
  snapshot,
  coordinatedFresh,
  t,
}: {
  snapshot: Snapshot;
  coordinatedFresh: boolean;
  t: (key: TextKey) => string;
}) {
  const view = cleaningView(snapshot, coordinatedFresh);
  if (!view) return null;
  const { stage, stages, percent, estimated, overall, activity, steps } = view;
  const several = stages !== undefined && stages > 1;
  const position = !several
    ? undefined
    : stage === undefined
      ? t('cleaningStagesUnknown').replace('{total}', String(stages))
      : t('cleaningStageOf').replace('{stage}', String(stage)).replace('{total}', String(stages));
  // A single-stage program already names its activity in the title.
  const doing = activity && activity !== view.title ? t(activity) : undefined;
  const bar = percent !== undefined && {
    role: 'progressbar',
    'aria-valuemin': 0,
    'aria-valuemax': 100,
    'aria-valuenow': percent,
    'aria-label': t(several ? 'cleaningStageProgress' : 'cleaningTaskProgress'),
  };
  return (
    <section className="cleaning-progress" data-tone={view.tone} aria-label={t('cleaningProgressTitle')}>
      <div className="cleaning-ring" {...bar}>
        <svg viewBox="0 0 64 64" aria-hidden="true">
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
          <ActivityIcon value={activity} size={23} />
        ) : (
          <bdi>
            {estimated && '~'}
            {percent}
            <small>%</small>
          </bdi>
        )}
      </div>
      <div className="cleaning-progress-main">
        <span className="cleaning-progress-label">{t('cleaningProgramLabel')}</span>
        <strong>{t(view.title)}</strong>
        {(position || doing) && (
          <span className="cleaning-progress-stage">
            {position}
            {position && doing && ' · '}
            {doing && <b>{doing}</b>}
          </span>
        )}
      </div>
      {view.note && <span className="cleaning-progress-note">{t(view.note)}</span>}
      {steps.length > 0 && (
        <div className="cleaning-program">
          <div
            className="cleaning-steps"
            {...(overall === undefined
              ? { 'aria-hidden': true }
              : {
                  role: 'progressbar',
                  'aria-label': t('cleaningOverall'),
                  'aria-valuemin': 0,
                  'aria-valuemax': 100,
                  'aria-valuenow': overall,
                })}
          >
            {steps.map(({ state, activity: kind }, index) => (
              <span className="cleaning-step" data-state={state} key={index}>
                <i>
                  <i style={{ width: `${state === 'done' ? 100 : state === 'current' ? (percent ?? 0) : 0}%` }} />
                </i>
                {kind && (
                  <span>
                    {state === 'done' ? (
                      <Check size={13} aria-hidden="true" />
                    ) : (
                      <ActivityIcon value={kind} size={13} />
                    )}
                    {t(kind)}
                  </span>
                )}
              </span>
            ))}
          </div>
          {overall !== undefined && (
            <p className="cleaning-overall">
              {t('cleaningOverall')} <bdi>{t('cleaningOverallAbout').replace('{percent}', String(overall))}</bdi>
              <small>{t('cleaningOverallHint')}</small>
            </p>
          )}
        </div>
      )}
    </section>
  );
}
