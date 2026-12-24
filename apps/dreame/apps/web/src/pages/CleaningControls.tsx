import { House, LayoutGrid, PanelLeftClose, ScanLine, ShieldCheck } from 'lucide-react';
import { CleaningLevels } from '../CleaningLevels';
import { RouteIcon } from '../CleaningChoiceIcons';
import { NativeShortcuts } from '../NativeShortcuts';
import { PlanCalibration } from '../PlanCalibration';
import type { Dashboard } from '../robot/useDashboard';
import { RoomProfiles } from '../RoomProfiles';
import { RoomShortcuts } from '../RoomShortcuts';
import { JobButtons } from '../shell/JobButtons';
import { DashboardStation } from '../shell/StationButtons';
import { shownTargets, type ControlsLayout } from './ControlPage';
import { GeniusControls, ModeControls } from './ModeControls';

const scopeItems = [
  ['all', House],
  ['rooms', LayoutGrid],
  ['zone', ScanLine],
] as const;

type Props = { dashboard: Dashboard };

/** What to clean, how, and when to start. */
export function CleaningControls({ dashboard, layout }: Props & { layout: ControlsLayout }) {
  const { t, demo, deviceId, robot } = dashboard;
  return (
    <section className="panel controls" aria-label={t('controls')}>
      <div className="control-body">
        <ScopeChoice dashboard={dashboard} collapse={() => layout.setCollapsed(true)} />
        <ScopeNotes dashboard={dashboard} />
        <RoomTools dashboard={dashboard} />
        {!demo && deviceId && <ProtectedArea dashboard={dashboard} layout={layout} />}
        {!demo && deviceId && <RobotShortcuts dashboard={dashboard} device={deviceId} />}
        <ModeControls dashboard={dashboard} />
        <GeniusControls dashboard={dashboard} />
        {robot.geniusActive ? (
          <p className="info-copy" role="status">
            {t('geniusManualLevels')}
          </p>
        ) : (
          <LevelsAndRoute dashboard={dashboard} />
        )}
        <DashboardStation dashboard={dashboard} />
      </div>
      <JobButtons dashboard={dashboard} />
    </section>
  );
}

function ScopeChoice({ dashboard, collapse }: Props & { collapse: () => void }) {
  const { t, robot, plan, work } = dashboard;
  return (
    <div className="control-group">
      <div className="scope-header">
        <h2>{t('scope')}</h2>
        <div className="scope-status">
          <button
            className="icon-button collapse-button"
            title={t('collapse')}
            aria-label={t('collapse')}
            onClick={collapse}
          >
            <PanelLeftClose size={17} />
          </button>
        </div>
      </div>
      <div className="segments scope-options" data-observing={robot.scopeLocked || undefined}>
        {scopeItems.map(([value, Icon]) => (
          <button
            type="button"
            key={value}
            aria-pressed={work.displayedScope === value}
            aria-haspopup={
              plan.scopeNeedsStop && value !== work.displayedScope && work.canSelectScope(value) ? 'dialog' : undefined
            }
            disabled={!work.canSelectScope(value)}
            onClick={() => work.requestScopeChange(value)}
          >
            <Icon size={15} aria-hidden="true" />
            {t(value)}
          </button>
        ))}
      </div>
    </div>
  );
}

/** What the running job reports about itself, and what the chosen scope still needs. */
function ScopeNotes({ dashboard }: Props) {
  const { t, demo, snapshot, robot, draft, maps, plan, controlled, mapRefresh } = dashboard;
  const { scopeLocked } = robot;
  const reportedScope = snapshot.cleaningScope;
  const { rooms, zones } = shownTargets(dashboard);
  return (
    <>
      {scopeLocked && (
        <p className="info-copy" role="status">
          {t(!reportedScope ? 'jobScopeUnknown' : 'jobScopeReported')}
        </p>
      )}
      {plan.scopeNeedsStop && plan.scopeChangeAvailable && (
        <p className="info-copy scope-change-hint">{t('scopeChangeHint')}</p>
      )}
      {scopeLocked && (reportedScope === 'rooms' || reportedScope === 'zone') && (
        <p className="info-copy">
          {reportedScope === 'rooms' && rooms.length ? `${rooms.length} ${t('selected')} · ` : ''}
          {reportedScope === 'zone' && zones.length ? `${zones.length} ${t('zone')} · ` : ''}
          {!(reportedScope === 'rooms' ? rooms.length : zones.length) && `${t('jobTargetsUnknown')} · `}
          {t('jobPassesUnknown')}
        </p>
      )}
      {scopeLocked && snapshot.deviceSettings?.customizedCleaning && (
        <p className="info-copy">{t('jobCustomizedSettings')}</p>
      )}
      {!scopeLocked && draft.scope !== 'all' && !demo && !maps.usable && (
        <p className="info-copy" role="status">
          {t(maps.onActiveMap ? 'mapNeedsRefresh' : 'mapWarning')}
        </p>
      )}
      {controlled && (
        <button
          type="button"
          className="text-button"
          disabled={mapRefresh.refreshing}
          onClick={() => void mapRefresh.refresh()}
        >
          {t(mapRefresh.refreshing ? 'mapLoading' : 'refreshRobotMap')}
        </button>
      )}
    </>
  );
}

function RoomTools({ dashboard }: Props) {
  const { t, demo, deviceId, session, robot, access, draft, maps, plan } = dashboard;
  const { map } = maps;
  if (robot.scopeLocked || draft.scope !== 'rooms' || !maps.onActiveMap || !map || !maps.current || !deviceId)
    return null;
  return (
    <div className="room-tools">
      {!demo && (
        <RoomProfiles
          key={deviceId + ':' + map.id + ':' + maps.revision}
          map={map}
          device={deviceId}
          disabled={plan.disabled || !robot.inactive || Boolean(robot.mapHold)}
          selected={draft.rooms}
          save={dashboard.saveMapEdit}
          t={t}
        />
      )}
      <RoomShortcuts
        key={`${deviceId}:${maps.id}`}
        device={deviceId}
        csrf={session.csrf}
        map={map}
        rooms={draft.rooms}
        passes={draft.passes}
        demo={demo}
        disabled={plan.independent || maps.stale || access.readOnlyAccount}
        load={draft.loadRooms}
        t={t}
      />
    </div>
  );
}

/** The temporary no-go area. Without a known floor or a session it is shown, and says what is missing. */
function ProtectedArea({ dashboard, layout }: Props & { layout: ControlsLayout }) {
  const { t, deviceId, session, snapshot, robotView, robot, access, draft, flights, maps, plan, command, work } =
    dashboard;
  const { planFloor, map } = maps;
  if (!deviceId || !planFloor || !session.csrf)
    return (
      <section className="control-group plan-card zone-card" aria-label={t('zoneTitle')}>
        <div className="zone-row">
          <button type="button" className="secondary-button zone-toggle" disabled>
            <ShieldCheck size={17} aria-hidden="true" />
            <span>{t('planManualApply')}</span>
          </button>
        </div>
        <p className="info-copy">{t('planActiveMap')}</p>
      </section>
    );
  return (
    <PlanCalibration
      key={`exclusion:${robotView.view}:${planFloor}`}
      device={deviceId}
      floor={planFloor}
      map={map?.id === planFloor ? map : undefined}
      csrf={session.csrf}
      t={t}
      open={layout.planOpen}
      setOpen={layout.setPlanOpen}
      snapshot={snapshot}
      mapReady={maps.usable && maps.id === planFloor}
      readOnly={access.readOnlyAccount}
      canStart={robot.inactive && !plan.disabled && !robot.mapHold}
      canStop={access.canStop && !flights.stopping}
      canHold={robot.coordinationFresh && snapshot.mapHoldReady === true}
      canYield={plan.canYield && !robot.mapHold && !work.yielding}
      verifyShortcutStop={robot.heldNativeStop ? work.verifyShortcutStop : undefined}
      canChooseArea={plan.canChooseArea}
      selectedArea={draft.selectedArea}
      chooseArea={draft.chooseArea}
      run={command}
      cancel={() => command({ kind: 'stop' })}
    />
  );
}

function RobotShortcuts({ dashboard, device }: Props & { device: string }) {
  const { t, session, snapshot, robotView, robot, access, flights, maps, plan, command, work } = dashboard;
  const free = robot.inactive && !plan.disabled;
  return (
    <NativeShortcuts
      key={`native:${robotView.view}`}
      device={device}
      csrf={access.readOnlyAccount ? undefined : session.csrf}
      map={maps.current ? maps.map : undefined}
      mapReady={maps.usable}
      canStart={free && !robot.mapHold}
      canStartHeld={free && robot.heldNative}
      canYield={plan.canYield && !work.yielding}
      snapshot={snapshot}
      coordinationFresh={robot.coordinationFresh}
      canStop={access.canStop && !flights.stopping && (!robot.mapHold || robot.heldNativeStop)}
      run={(data, held) => command(data, false, held)}
      t={t}
    />
  );
}

function LevelsAndRoute({ dashboard }: Props) {
  const { t, deviceId, snapshot, plan, work } = dashboard;
  const sweeping = snapshot.mode === 'sweep';
  const title = t(sweeping ? 'sweepRoute' : 'route');
  return (
    <>
      <CleaningLevels
        key={deviceId}
        snapshot={snapshot}
        disabled={plan.levelsDisabled}
        change={work.requestChange}
        t={t}
      />
      <div className="route-group">
        <h3>{title}</h3>
        <p>{t(sweeping ? 'sweepRouteNote' : 'routeNote')}</p>
        {snapshot.routes.length ? (
          <div className="route-choices" role="group" aria-label={title}>
            {snapshot.routes.map(value => (
              <button
                type="button"
                key={value}
                disabled={plan.levelsDisabled}
                aria-pressed={snapshot.route === value}
                onClick={() => {
                  if (snapshot.route !== value) work.requestChange({ kind: 'route', value });
                }}
              >
                <RouteIcon value={value} />
                {t(value)}
              </button>
            ))}
          </div>
        ) : (
          <p className="info-copy">{t(sweeping ? 'sweepRouteUnavailable' : 'routeUnavailable')}</p>
        )}
      </div>
    </>
  );
}
