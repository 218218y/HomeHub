import { ChevronDown } from 'lucide-react';
import type { TextKey } from '../../../../packages/i18n';
import { DryingProgress } from '../DryingProgress';
import { Maintenance } from '../Maintenance';
import type { Dashboard } from '../robot/useDashboard';
import { CancelButton, canCancelWork } from '../shell/JobButtons';
import { offeredStationActions, StationButtons } from '../shell/StationButtons';
import { StationMaintenanceControls } from '../StationMaintenance';

export function StationPage({ dashboard }: { dashboard: Dashboard }) {
  const { t, snapshot, robotView, robot, plan, command } = dashboard;
  const offered = offeredStationActions(dashboard).length > 0 || canCancelWork(dashboard);
  return (
    <div className="secondary-content station-layout">
      <div className="station-controls-column">
        <section className="panel detail">
          <h2>{t('station')}</h2>
          {snapshot.stationStatus === 'stationDrying' ? (
            <DryingProgress snapshot={snapshot} t={t} />
          ) : (
            snapshot.stationStatus && <p dir="auto">{t(snapshot.stationStatus as TextKey)}</p>
          )}
          {Boolean(snapshot.supplies?.length) && (
            <dl>
              {snapshot.supplies?.map(item => (
                <div className="supply-line" key={item.name}>
                  <dt>{t(item.name as TextKey)}</dt>
                  <dd>{t(item.state as TextKey)}</dd>
                </div>
              ))}
            </dl>
          )}
          {offered ? (
            <div className="station-actions">
              <StationButtons dashboard={dashboard} />
              <CancelButton dashboard={dashboard} />
            </div>
          ) : (
            <p>{t('noStation')}</p>
          )}
          <EmptyFrequency dashboard={dashboard} />
        </section>
        <StationMaintenanceControls
          key={`station-maintenance:${robotView.view}`}
          actions={snapshot.stationMaintenance}
          status={snapshot.stationStatus}
          disabled={plan.disabled || Boolean(robot.mapHold) || !robot.inactive}
          t={t}
          start={kind => command({ kind })}
        />
      </div>
      <Maintenance
        key={snapshot.device?.id ?? 'none'}
        parts={snapshot.consumables}
        disabled={plan.settingsDisabled}
        idle={robot.inactive}
        reset={id => command({ kind: 'resetConsumable', id })}
        t={t}
      />
    </div>
  );
}

function EmptyFrequency({ dashboard }: { dashboard: Dashboard }) {
  const { t, snapshot, robot, plan, command } = dashboard;
  const frequency = snapshot.autoEmptyFrequency;
  if (snapshot.deviceSettings?.autoEmptyMode !== undefined) return null;
  if (frequency == null) return null;
  return (
    <>
      <label className="setting-line station-frequency">
        <span>{t('emptyFrequency')}</span>
        <span className="small-select">
          <select
            value={frequency}
            disabled={plan.settingsDisabled || !robot.inactive || snapshot.freshness?.stationSettingsStale === true}
            onChange={event =>
              void command({
                kind: 'setting',
                setting: { kind: 'autoEmptyFrequency', value: Number(event.target.value) },
              })
            }
          >
            {frequency === 0 && (
              <option value="0" disabled>
                —
              </option>
            )}
            {Array.from({ length: 10 }, (_, index) => (
              <option key={index + 1}>{index + 1}</option>
            ))}
          </select>
          <ChevronDown size={14} />
        </span>
      </label>
      {snapshot.freshness?.stationSettingsStale && (
        <p className="info-copy" role="status">
          {t('stationSettingAged')}
        </p>
      )}
    </>
  );
}
