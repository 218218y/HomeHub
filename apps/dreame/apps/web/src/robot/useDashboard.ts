import { useCallback, useState } from 'react';
import type { MapEdit, Receipt } from '../../../../packages/api-contracts';
import type { Language, TextKey } from '../../../../packages/i18n';
import { viewOnlyPage } from '../../../../../../shared/ui/react/device-client.ts';
import { usePageRole } from '../../../../../../shared/ui/react/usePageRole.ts';
import { read, runtimePath } from '../api';
import { useCleaningDefaults } from '../CleaningDefaults';
import { useDreameSession } from '../useDreameSession';
import { useQuestion } from '../useQuestion';
import { cleaningPlan } from './cleaningPlan';
import { robotAccess, robotState } from './robotState';
import { useAccount } from './useAccount';
import { useCleaningDraft } from './useCleaningDraft';
import { useClock } from './useClock';
import { useCommand, useFlights } from './useCommands';
import { useDashboardMaps, useMapRefresh } from './useDashboardMaps';
import { useDemoHome } from './useDemoHome';
import { useRobotView } from './useRobotView';
import { useWork } from './useWork';

type Input = {
  lang: Language;
  t: (key: TextKey) => string;
  openPage: (page: 'control' | 'settings') => void;
};

/**
 * One robot, as every page of the application sees it. Each part has one owner: the session, the
 * demonstration, the maps, the choice for the next cleaning, and the commands. This only connects them.
 */
export function useDashboard({ lang, t, openPage }: Input) {
  const session = useDreameSession();
  const demoHome = useDemoHome();
  const clock = useClock();
  const { demo } = demoHome;
  const { csrf, available, streamLost, refreshSession } = session;
  const snapshot = demo ? demoHome.snapshot : session.realState;
  const deviceId = snapshot.device?.id;
  const robotView = useRobotView(demo ? 'demo' : (deviceId ?? '') + ':' + (snapshot.runtimeGeneration ?? ''));
  const { view, isCurrent } = robotView;
  const runtimeGeneration = snapshot.runtimeGeneration;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runtimePath reads only the identity and generation of the snapshot.
  const scopedPath = useCallback((path: string) => runtimePath(path, snapshot), [deviceId, runtimeGeneration]);
  const cleaningDefaults = useCleaningDefaults(demo || !available ? undefined : deviceId, csrf);
  const maps = useDashboardMaps({
    snapshot,
    demoMaps: demo ? demoHome.maps : undefined,
    connected: available && !streamLost,
    clock,
    robotView,
  });
  usePageRole();
  const [authBusy, setAuthBusy] = useState(false);
  const robot = robotState(snapshot, demo, clock);
  const access = robotAccess({
    snapshot,
    demo,
    viewOnly: viewOnlyPage(),
    authBusy,
    available,
    streamLost,
    csrf,
    sharedRun: robot.sharedRun,
  });
  const draft = useCleaningDraft({
    view,
    demo,
    deviceId,
    mapId: maps.id,
    revision: maps.revision,
    separatePassesAvailable: robot.separatePassesAvailable,
  });
  const flights = useFlights(view);
  const plan = cleaningPlan({ snapshot, demo, robot, access, map: maps, selection: draft, flight: flights });
  const command = useCommand({
    snapshot,
    csrf,
    robot,
    access,
    robotView,
    flights,
    refreshSession,
    demo: demo ? demoHome.run : undefined,
  });
  const question = useQuestion(t);
  const ask = (text: TextKey) => question.ask(t(text));
  const work = useWork({
    snapshot,
    demo,
    robot,
    robotView,
    flights,
    draft,
    plan,
    map: maps,
    hasMap: Boolean(maps.map),
    command,
    ask,
  });
  const mapRefresh = useMapRefresh({
    snapshot,
    csrf,
    robotView,
    reload: () => {
      refreshSession();
      maps.retry();
    },
  });

  function changeMode(enabled: boolean, page: 'control' | 'settings' = 'control') {
    demoHome.choose(enabled);
    draft.restart();
    maps.setFloor('');
    robotView.setNotice(undefined);
    work.closeConfirmation();
    openPage(page);
  }
  const account = useAccount({
    session,
    demo,
    busy: authBusy,
    setBusy: setAuthBusy,
    changeMode,
    setNotice: robotView.setNotice,
    ask,
    forgetMaps: () => maps.repository.clear(),
  });

  async function saveMapEdit(edit: MapEdit): Promise<Receipt | undefined> {
    const { map, id: mapId, revision } = maps;
    if (!map || !maps.usable || !robot.inactive || !access.canControl) return;
    if (robot.exclusionBusy || flights.pending || robot.scopeLocked || robot.betweenStages) return;
    if (robot.mapHold || robot.furnitureOnly) {
      if (!robot.furnitureOnly || edit.kind !== 'furniture') return;
    }
    if (demo) {
      demoHome.editMap(mapId, map, edit);
      robotView.setNotice('editSaved');
      return { id: crypto.randomUUID(), status: 'verified' };
    }
    return command({ kind: 'editMap', mapId, revision, edit }, false, undefined, robot.sharedRun?.id);
  }
  async function acknowledgeNotice(id: string) {
    if (!deviceId || !csrf || access.readOnlyAccount) return;
    await read(
      scopedPath(`/devices/${encodeURIComponent(deviceId)}/attention/${encodeURIComponent(id)}/acknowledge`),
      value => {
        if (typeof value !== 'object' || !value || !('acknowledged' in value) || value.acknowledged !== true)
          throw new Error('acknowledgement unavailable');
        return value;
      },
      'POST',
      {},
      csrf,
    );
    if (isCurrent()) refreshSession();
  }
  const connection: TextKey = demo
    ? 'demo'
    : streamLost || !available
      ? 'bridgeOffline'
      : snapshot.connection === 'reconnecting' && snapshot.recovery
        ? snapshot.recovery.reason === 'network'
          ? 'reconnectingNetwork'
          : 'reconnectingCloud'
        : snapshot.connection;
  return {
    t,
    lang,
    session,
    demo,
    clock,
    snapshot,
    deviceId,
    /** The real robot, when this page may change something of it. */
    controlled: !demo && !access.readOnlyAccount && deviceId && csrf ? { id: deviceId, csrf } : undefined,
    robotView,
    scopedPath,
    connection,
    cleaningDefaults,
    maps,
    mapRefresh,
    robot,
    access,
    draft,
    flights,
    plan,
    command,
    work,
    account,
    /** The question of `work` or `account` that waits for an answer. */
    question: question.confirmation,
    changeMode,
    saveMapEdit,
    acknowledgeNotice,
  };
}

export type Dashboard = ReturnType<typeof useDashboard>;
