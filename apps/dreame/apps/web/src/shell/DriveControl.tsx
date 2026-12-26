import { ManualDrive } from '../ManualDrive';
import { MapView } from '../MapView';
import type { Bounds } from '../../../../packages/api-contracts';
import { cleaningZoneCommand, validBounds } from '../cleaningZones';
import { timeFormat } from '../robot/timeFormats';
import type { Dashboard } from '../robot/useDashboard';

/** Driving by hand and going to a point. Stays mounted while pages change, so a drive is never left behind. */
export function DriveControl(props: {
  dashboard: Dashboard;
  host: HTMLDivElement | null;
  stationHost: HTMLDivElement | null;
}) {
  const { dashboard, host, stationHost } = props;
  const { t, lang, controlled, snapshot, session, robot, access, plan, maps, command, scopedPath } = dashboard;
  if (!controlled) return null;
  const { drive } = maps;
  const spot = spotAtRobot(dashboard, dashboard.clock);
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
      spotPositionAt={spot?.at}
      cleanSpot={
        spot &&
        (() => {
          const current = spotAtRobot(dashboard, Date.now());
          if (!current) {
            dashboard.robotView.setNotice('driveSpotUnavailable');
            return;
          }
          void command({
            ...cleaningZoneCommand([current.bounds], drive.id, drive.revision, 1),
            expectedMode: current.mode,
          });
        })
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

function spotAtRobot({ maps, snapshot, robot }: Dashboard, now: number) {
  const { drive } = maps;
  const { map, current } = drive.geometry;
  const pose = drive.live?.robot;
  const at = snapshot.freshness?.progressAt;
  if (
    !pose ||
    at == null ||
    Math.abs(now - at) > 10_000 ||
    snapshot.freshness?.robot !== 'fresh' ||
    !map ||
    !current ||
    maps.stale ||
    maps.active?.id !== drive.id ||
    maps.active?.revision !== drive.revision ||
    robot.geniusActive ||
    !snapshot.mode
  )
    return undefined;
  const [left, bottom, right, top] = map.bounds;
  const { x, y } = pose;
  if (x < left || x > right || y < bottom || y > top) return undefined;
  const bounds: Bounds = [
    Math.max(left, x - 750),
    Math.max(bottom, y - 750),
    Math.min(right, x + 750),
    Math.min(top, y + 750),
  ];
  const restricted = snapshot.mode === 'sweep' ? map.noGo : [...map.noGo, ...(map.noMop ?? [])];
  if (
    !validBounds(bounds) ||
    restricted.some(([x0, y0, x1, y1]) => x0 < bounds[2] && x1 > bounds[0] && y0 < bounds[3] && y1 > bounds[1])
  )
    return undefined;
  return { at, bounds, mode: snapshot.mode };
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
