import { useEffect, useState, type CSSProperties } from 'react';
import { BatteryCharging, Clock3, LogIn, ScanLine, Settings2 } from 'lucide-react';
import { cleaningView } from '../cleaningView';
import { CleaningProgress } from '../CleaningProgress';
import { DashboardResize, readDashboardWidth } from '../DashboardResize';
import { DryingProgress } from '../DryingProgress';
import { FaultAlerts } from '../FaultAlerts';
import { MapView } from '../MapView';
import { readPreference, savePreference } from '../robot/preferences';
import { robotFaults } from '../robot/robotState';
import { timeFormat } from '../robot/timeFormats';
import type { Dashboard } from '../robot/useDashboard';
import { JobButtons } from '../shell/JobButtons';
import { Metric } from '../shell/Metric';
import { DashboardStation } from '../shell/StationButtons';
import { StatusControl } from '../shell/StatusControl';
import { CleaningControls } from './CleaningControls';

/** Where the driving controls draw their buttons on the present page. */
export type DriveHosts = {
  setDriveHost: (host: HTMLDivElement | null) => void;
  setStationHost: (host: HTMLDivElement | null) => void;
};
/** How the person arranged the controls; kept while other pages are open. */
export type ControlsLayout = ReturnType<typeof useControlsLayout>;

export function useControlsLayout() {
  const [collapsed, setCollapsed] = useState(() => readPreference('dreame.controls.collapsed') === 'yes');
  const [width, setWidth] = useState(readDashboardWidth);
  const [planOpen, setPlanOpen] = useState(false);
  useEffect(() => savePreference('dreame.controls.collapsed', collapsed ? 'yes' : 'no'), [collapsed]);
  return { collapsed, setCollapsed, width, setWidth, planOpen, setPlanOpen };
}

type Props = { dashboard: Dashboard; hosts: DriveHosts; layout: ControlsLayout };

export function ControlPage({ dashboard, hosts, layout }: Props) {
  const { t } = dashboard;
  const { collapsed, width } = layout;
  return (
    <div
      className={`dashboard ${collapsed ? 'collapsed' : ''}`}
      style={width ? ({ '--controls-width': `${width}px` } as CSSProperties) : undefined}
    >
      <DashboardMap dashboard={dashboard} hosts={hosts} />
      {!collapsed && <DashboardResize width={width} change={layout.setWidth} t={t} />}
      {collapsed ? (
        <CompactControls dashboard={dashboard} expand={() => layout.setCollapsed(false)} />
      ) : (
        <CleaningControls dashboard={dashboard} layout={layout} />
      )}
    </div>
  );
}

function CompactControls({ dashboard, expand }: { dashboard: Dashboard; expand: () => void }) {
  const { t, robot, plan } = dashboard;
  return (
    <div className="panel compact-controls">
      <button className="icon-button" onClick={expand} aria-label={t('expand')} title={t('expand')}>
        <Settings2 size={20} />
      </button>
      {plan.coordinatedCommand && !robot.jobAction && !plan.independent && (
        <p className="info-copy">{t('coordinatedStart')}</p>
      )}
      {plan.independent && !robot.jobAction && !plan.directPassCommand && !plan.coordinatedCommand && (
        <p className="info-copy">{t('independentExpand')}</p>
      )}
      <DashboardStation dashboard={dashboard} />
      <JobButtons dashboard={dashboard} />
    </div>
  );
}

function DashboardMap({ dashboard, hosts }: { dashboard: Dashboard; hosts: DriveHosts }) {
  const { t, lang, demo, snapshot, session, controlled, connection, robot, access, draft, plan, work } = dashboard;
  const { maps, mapRefresh, account } = dashboard;
  const { scopeLocked, phase, coordinationFresh } = robot;
  const programRuns = scopeLocked || robot.betweenStages;
  const canEdit =
    !!maps.map &&
    maps.usable &&
    access.canControl &&
    !robot.exclusionBusy &&
    !programRuns &&
    (robot.furnitureOnly ? robot.inactive && !!maps.map.furnitureRevision : !robot.mapHold);
  const { rooms, zones } = shownTargets(dashboard);
  return (
    <MapView
      map={maps.map}
      live={maps.live}
      liveDock={maps.liveDock}
      liveProgressStale={maps.progressStale}
      savedCatalogue={maps.onActiveMap && snapshot.activeMapSource === 'savedCatalogue'}
      hideSavedRobot={!demo && (snapshot.activeMapSource === 'savedCatalogue' || !maps.onActiveMap)}
      progress={
        !demo &&
        (cleaningView(snapshot, coordinationFresh) ? (
          <CleaningProgress snapshot={snapshot} coordinatedFresh={coordinationFresh} t={t} />
        ) : (
          <DryingProgress snapshot={snapshot} t={t} />
        ))
      }
      dockedOnMap={
        maps.usable &&
        snapshot.connection === 'online' &&
        (phase === 'docked' || phase === 'stationBusy') &&
        snapshot.charging === true
      }
      deviceId={snapshot.device?.id ?? 'none'}
      demo={demo}
      scope={work.displayedScope ?? 'all'}
      rooms={rooms}
      scopeLocked={programRuns}
      activeZones={zones}
      cleaningJob={robot.cleaningJob || robot.betweenStages}
      zones={programRuns ? [] : draft.zones}
      toggleRoom={draft.toggleRoom}
      addZone={draft.addZone}
      updateZone={draft.updateZone}
      removeZone={draft.removeZone}
      clearZones={draft.clearZones}
      maps={snapshot.maps}
      mapId={maps.id}
      setMapId={maps.setFloor}
      t={t}
      connection={connection}
      updated={maps.updatedAt ? timeFormat(lang).format(maps.updatedAt) : undefined}
      csrf={session.csrf}
      mapState={
        demo || !maps.id
          ? undefined
          : maps.failed
            ? 'failed'
            : !maps.current
              ? 'loading'
              : maps.stale
                ? 'stale'
                : undefined
      }
      retryMap={session.csrf && !access.readOnlyAccount ? () => void mapRefresh.refresh() : maps.retry}
      refresh={controlled ? { run: () => void mapRefresh.refresh(), busy: mapRefresh.refreshing } : undefined}
      warning={!demo && <MapWarnings dashboard={dashboard} />}
      headerAction={
        <div className="map-header-controls">
          {controlled && <div className="drive-station-host" ref={hosts.setStationHost} />}
          <StatusControl dashboard={dashboard} />
        </div>
      }
      driveAction={controlled && <div className="drive-host" ref={hosts.setDriveHost} />}
      metrics={
        <div className="metrics" role="group" aria-label={t('metrics')}>
          <Metric
            label={t('battery')}
            value={snapshot.battery == null ? undefined : `${snapshot.battery}%`}
            icon={<BatteryCharging size={17} />}
          />
          <Metric label={t('area')} value={snapshot.area} unit={t('sqm')} icon={<ScanLine size={16} />} />
          <Metric label={t('time')} value={snapshot.minutes} unit={t('mins')} icon={<Clock3 size={16} />} />
        </div>
      }
      connect={
        (!session.realState.device || demo || account.needsLogin) && (
          <button className="secondary-button connect-button" onClick={account.openConnection}>
            <LogIn size={15} />
            {t(account.connectLabel)}
          </button>
        )
      }
      canEdit={canEdit}
      furnitureOnly={robot.furnitureOnly}
      editHold={robot.sharedRun?.id}
      canSave={canEdit && maps.current && robot.inactive && !plan.disabled && !maps.stale}
      saveEdit={dashboard.saveMapEdit}
    />
  );
}

/** The rooms and zones on the map: of the running job while there is one, otherwise the person's choice. */
function shownTargets({ snapshot, robot, maps, draft }: Dashboard) {
  if (!robot.scopeLocked && !robot.betweenStages) return { rooms: draft.rooms, zones: [] };
  const job = !maps.stale && !maps.progressStale && maps.onActiveMap ? maps.live : undefined;
  // Between two stages the robot reports no task, and so no kind of area either.
  if (robot.betweenStages) return { rooms: job?.activeRooms ?? [], zones: job?.activeZones ?? [] };
  return {
    rooms: snapshot.cleaningScope === 'rooms' ? (job?.activeRooms ?? []) : [],
    zones: snapshot.cleaningScope === 'zone' ? (job?.activeZones ?? []) : [],
  };
}

function MapWarnings({ dashboard }: { dashboard: Dashboard }) {
  const { t, lang, deviceId, snapshot, session, robot, controlled } = dashboard;
  const faults = robotFaults(snapshot);
  const pausedWithoutReason =
    robot.scopeLocked &&
    robot.phase === 'paused' &&
    !robot.sharedRun &&
    snapshot.pauseReason !== 'docking' &&
    !snapshot.attention?.length &&
    !faults.length;
  return (
    <>
      <FaultAlerts
        key={deviceId}
        faults={faults}
        attention={snapshot.attention}
        lang={lang}
        t={t}
        acknowledge={controlled && dashboard.acknowledgeNotice}
      />
      {!session.available && !faults.length && !snapshot.attention?.length && (
        <div className="map-warning" role="status">
          {t('unavailable')}
        </div>
      )}
      {pausedWithoutReason && (
        <div className="map-warning" data-note="true" role="status">
          {t('pausedWithoutReason')}
        </div>
      )}
    </>
  );
}
