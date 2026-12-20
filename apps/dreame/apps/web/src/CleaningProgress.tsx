import type { Snapshot } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';

export function CleaningProgress({ snapshot, coordinatedFresh, t }: {
  snapshot: Snapshot; coordinatedFresh: boolean; t: (key: TextKey) => string;
}) {
  const run = snapshot.sharedRun && !snapshot.sharedRun.mapHold ? snapshot.sharedRun : undefined;
  const job = snapshot.cleaningJob === true && ['cleaning', 'paused'].includes(snapshot.phase);
  if (!run && !job) return null;
  const percent = job && snapshot.connection === 'online' && (!run ||
    coordinatedFresh && run.state === 'dispatching' && !run.startUnconfirmed && !run.stationPending)
    ? snapshot.cleaningProgress ?? undefined : undefined;
  return <div className="cleaning-progress">
    {run && <div className="cleaning-progress-line">
      <span>{t('cleaningProgramProgress')}</span>
      {coordinatedFresh ? <>
        <progress aria-label={t('cleaningProgramProgress')} max={run.total} value={run.stage}/>
        <bdi>{run.stage}/{run.total}</bdi>
      </> : <small>{t('cleaningProgressUnavailable')}</small>}
    </div>}
    {job && <div className="cleaning-progress-line">
      <span>{snapshot.mode ? t(snapshot.mode) : t('cleaningCurrentProgress')}</span>
      {percent !== undefined ? <>
        <progress aria-label={t('cleaningCurrentProgress')} max={100} value={percent}/>
        <bdi>{percent}%</bdi>
      </> : <small>{t('cleaningProgressUnavailable')}</small>}
    </div>}
  </div>;
}
