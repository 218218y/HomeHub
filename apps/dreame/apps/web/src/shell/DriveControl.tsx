import { LazySection, lazyComponent } from '../LazySection';
import { ManualDrive } from '../ManualDrive';
import { MapView } from '../MapView';
import { cleaningZoneCommand } from '../cleaningZones';
import { stoppableDrying } from '../dryingYield';
import { positionTime, spotAtRobot } from '../robot/spotAtRobot';
import { requestMap } from '../robot/useDashboardMaps';
import { timeFormat } from '../robot/timeFormats';
import type { Dashboard } from '../robot/useDashboard';

const CameraPanel = lazyComponent(async () => (await import('../camera/CameraPanel')).CameraPanel);
const VideoPanel = lazyComponent(async () => (await import('../camera/VideoPanel')).VideoPanel);

/** Driving by hand and going to a point. Stays mounted while pages change, so a drive is never left behind. */
export function DriveControl(props: {
  dashboard: Dashboard;
  host: HTMLDivElement | null;
  stationHost: HTMLDivElement | null;
}) {
  const { dashboard, host, stationHost } = props;
  const { t, lang, controlled, snapshot, session, robot, access, plan, work, maps, command, scopedPath } = dashboard;
  if (!controlled) return null;
  const { drive } = maps;
  return (
    <ManualDrive
      key={dashboard.robotView.view}
      device={controlled.id}
      csrf={controlled.csrf}
      path={scopedPath('/drive')}
      online={access.canControl && !session.streamLost && !robot.exclusionBusy}
      lang={lang}
      t={t}
      host={host}
      stationHost={stationHost}
      targetMap={drive.target}
      coordinated={snapshot.coordinationArmed === true}
      canNavigate={!plan.disabled && robot.inactive && (snapshot.battery ?? 0) >= 20 && !maps.stale}
      canStopNavigation={access.canStop}
      navigate={target => command({ kind: 'goTo', ...target })}
      stopNavigation={() => command({ kind: 'stop' })}
      canDock={!plan.disabled && !robot.active && robot.phase === 'idle'}
      returningToDock={robot.phase === 'returning'}
      atDock={robot.phase === 'docked'}
      dock={() => command({ kind: 'dock' })}
      leaveTaskAndDock={
        !plan.disabled && robot.active && robot.canCancel ? () => work.requestChange({ kind: 'dock' }) : undefined
      }
      robotActive={robot.active}
      drying={stoppableDrying(snapshot)}
      stopDrying={() => command({ kind: 'stopDry' })}
      positionAt={positionTime(dashboard)}
      refreshPosition={signal => requestMap(snapshot, controlled.csrf, signal)}
      cleanSpot={async after => {
        const spot = spotAtRobot(dashboard, after);
        if ('refused' in spot) return spot.refused;
        const zone = cleaningZoneCommand([spot.bounds], drive.id, drive.revision, 1);
        const receipt = await command({ ...zone, expectedMode: spot.mode });
        return receipt?.status === 'accepted' || receipt?.status === 'verified' ? undefined : 'cleanRefused';
      }}
      camera={
        snapshot.device?.camera
          ? {
              views: snapshot.device.video ? ['video', 'photos'] : ['photos'],
              available: access.canControl && !session.streamLost,
              show: ({ view, moving, ...options }) => {
                const shared = { ...options, scopedPath, csrf: controlled.csrf, t };
                return (
                  <LazySection t={t} key={view}>
                    {view === 'video' ? (
                      <VideoPanel {...shared} />
                    ) : (
                      <CameraPanel {...shared} moving={moving} lang={lang} />
                    )}
                  </LazySection>
                );
              },
            }
          : undefined
      }
      map={({ headerAction, targetSelection }) => (
        <>
          <MapView
            headerAction={headerAction}
            driveTarget={targetSelection}
            map={drive.geometry.map}
            live={drive.live}
            liveDock={drive.liveDock}
            deviceId={controlled.id}
            demo={false}
            scope="all"
            rooms={[]}
            toggleRoom={() => {}}
            maps={[]}
            mapId={drive.id}
            setMapId={() => {}}
            t={t}
            readOnly
            drivePreview
            canEdit={false}
            canSave={false}
            saveEdit={async () => undefined}
            mapState={drive.geometry.error ? 'failed' : drive.id && !drive.geometry.current ? 'loading' : undefined}
            retryMap={drive.geometry.retry}
          />
          <DrivePosition dashboard={dashboard} />
        </>
      )}
    />
  );
}

/** Where the robot said it is, when it said so, and what is not certain about the map. */
function DrivePosition({ dashboard }: { dashboard: Dashboard }) {
  const { t, lang, clock, snapshot, maps } = dashboard;
  const { geometry, live } = maps.drive;
  const hebrew = lang === 'he';
  const time = live?.robot ? snapshot.freshness?.progressAt : undefined;
  const fresh = time != null && clock - time <= 10_000 && dashboard.connection === 'online';
  return (
    <div className="drive-position" data-fresh={fresh}>
      <i aria-hidden="true" />
      {time != null
        ? (hebrew ? 'מיקום אחרון שהתקבל' : 'Last reported position') + ' · ' + timeFormat(lang, true).format(time)
        : live?.robot
          ? hebrew
            ? 'מיקום שדווח ללא זמן עדכון'
            : 'Reported position · update time unknown'
          : hebrew
            ? 'טרם התקבל מיקום עדכני של השואב'
            : 'No reported robot position yet'}
      {!fresh && time != null && <span>{hebrew ? ' · ייתכן שהמיקום השתנה' : ' · Position may have changed'}</span>}
      {geometry.map && !maps.navigation && (
        <span role="status">
          <bdi>{geometry.map.name}</bdi> · {t('driveMapUnconfirmed')}
        </span>
      )}
      {geometry.map && maps.navigation && !maps.active && (
        <span role="status">
          <bdi>{geometry.map.name}</bdi> · {t('driveSingleMap')}
        </span>
      )}
      {geometry.map && !geometry.current && <span role="status">{t('mapStale')}</span>}
      {geometry.map && geometry.error && (
        <button type="button" className="text-button" onClick={geometry.retry}>
          {t('retry')}
        </button>
      )}
    </div>
  );
}
