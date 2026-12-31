import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { subscribePresentation } from '../../../../../shared/ui/react/presentation';
import { decodePhotos, decodeSchedules } from '../../../packages/api-contracts/decode';
import type { TextKey } from '../../../packages/i18n';
import { read } from './api';
import { LazySection, lazyComponent } from './LazySection';
import { ControlPage, useControlsLayout, type DriveHosts } from './pages/ControlPage';
import { HistoryPage } from './pages/HistoryPage';
import { SettingsPage, useSupervised } from './pages/SettingsPage';
import { StationPage } from './pages/StationPage';
import { useDashboard, type Dashboard } from './robot/useDashboard';
import { AccountDialog } from './shell/AccountDialog';
import { ConfirmationDialog } from './shell/ConfirmationDialog';
import { DriveControl } from './shell/DriveControl';
import { CancelButton } from './shell/JobButtons';
import { MobileHeader, Sidebar, type Page } from './shell/Navigation';
import { Notices } from './shell/Notices';
import { RunBanners } from './shell/RunBanners';
import { documentLanguage, useTranslations } from './useTranslations';

// Not part of the control dashboard: each loads when its screen is opened.
const Schedules = lazyComponent(async () => (await import('./Schedules')).Schedules);
const ObstaclePhotos = lazyComponent(async () => (await import('./ObstaclePhotos')).ObstaclePhotos);
const CameraAlbum = lazyComponent(async () => (await import('./camera/CameraAlbum')).CameraAlbum);
const noDemoPhotos = async () => [];

function useText() {
  const lang = useSyncExternalStore(subscribePresentation, documentLanguage);
  const texts = useTranslations(lang);
  const t = useCallback((key: TextKey) => texts[key] ?? key, [texts]);
  return { lang, t };
}

export function App() {
  const { lang, t } = useText();
  const [page, setPage] = useState<Page>(() =>
    /^#schedules(?:\?|$)/.test(globalThis.location?.hash ?? '') ? 'schedules' : 'control',
  );
  const dashboard = useDashboard({ lang, t, openPage: setPage });
  return <Application dashboard={dashboard} page={page} setPage={setPage} />;
}

type ApplicationProps = { dashboard: Dashboard; page: Page; setPage: (page: Page) => void };

function Application({ dashboard, page, setPage }: ApplicationProps) {
  const { t, demo, deviceId, session, access, maps } = dashboard;
  const { workspace, openJournal } = usePageEntry(dashboard, page, setPage);
  const [driveHost, setDriveHost] = useState<HTMLDivElement | null>(null);
  const [stationHost, setStationHost] = useState<HTMLDivElement | null>(null);
  const hosts: DriveHosts = { setDriveHost, setStationHost };
  const layout = useControlsLayout();
  const supervised = useSupervised(dashboard, !demo && page === 'settings');
  useMapVisibility(page === 'control' && !demo && Boolean(maps.map || maps.drive.geometry.map), session.setMapVisible);
  return (
    <div className="app-shell">
      <Sidebar dashboard={dashboard} page={page} open={setPage} />
      <main>
        {page === 'control' && <h1 className="sr-only">{t(page)}</h1>}
        <MobileHeader dashboard={dashboard} open={setPage} />
        <div className="content" data-page={page} ref={workspace}>
          <RunBanners
            dashboard={dashboard}
            offerHeldArea={page === 'control' && !(deviceId && maps.planFloor && session.csrf)}
          />
          {page === 'control' ? (
            <ControlPage dashboard={dashboard} hosts={hosts} layout={layout} />
          ) : (
            <>
              <header className="page-title">
                <h1 data-page-entry key={page}>
                  {t(page)}
                </h1>
                {page !== 'station' && access.canStop && <CancelButton dashboard={dashboard} />}
              </header>
              {page === 'station' && <StationPage dashboard={dashboard} />}
              {page === 'history' && <HistoryPage dashboard={dashboard} />}
              {page === 'schedules' && <SchedulesPage dashboard={dashboard} openJournal={openJournal} />}
              {page === 'photos' && <PhotosPage dashboard={dashboard} />}
              {page === 'settings' && <SettingsPage dashboard={dashboard} hosts={hosts} supervised={supervised} />}
            </>
          )}
        </div>
        <ConfirmationDialog dashboard={dashboard} />
        {dashboard.question}
        <Notices dashboard={dashboard} openJournal={openJournal} />
      </main>
      <DriveControl dashboard={dashboard} host={driveHost} stationHost={stationHost} />
      <AccountDialog dashboard={dashboard} />
    </div>
  );
}

function SchedulesPage({ dashboard, openJournal }: { dashboard: Dashboard; openJournal: () => void }) {
  const { t, demo, snapshot, robotView, maps, command, scopedPath } = dashboard;
  const load = useCallback(
    (signal: AbortSignal) => read(scopedPath('/schedules'), decodeSchedules, 'GET', undefined, undefined, signal),
    [scopedPath],
  );
  return (
    <LazySection key={`schedules:${robotView.view}`} t={t}>
      <Schedules
        snapshot={snapshot}
        demo={demo}
        t={t}
        load={load}
        mapRepository={maps.repository}
        openJournal={openJournal}
        save={(change, revision) => command({ kind: 'schedule', revision, change })}
      />
    </LazySection>
  );
}

function PhotosPage({ dashboard }: { dashboard: Dashboard }) {
  const { t, lang, demo, controlled, snapshot, robotView, access, scopedPath } = dashboard;
  const load = useCallback(
    (signal: AbortSignal) => read(scopedPath('/obstacles'), decodePhotos, 'GET', undefined, undefined, signal),
    [scopedPath],
  );
  return (
    <LazySection key={`photos:${robotView.view}`} t={t}>
      {controlled && snapshot.device?.camera && (
        <CameraAlbum online={access.liveData} scopedPath={scopedPath} t={t} lang={lang} />
      )}
      <ObstaclePhotos
        online={demo || access.liveData}
        scopedPath={scopedPath}
        load={demo ? noDemoPhotos : load}
        t={t}
      />
    </LazySection>
  );
}

function focusCommandJournal(workspace: HTMLElement | null) {
  const journal = workspace?.querySelector<HTMLElement>('#command-journal');
  journal?.focus({ preventScroll: true });
  journal?.scrollIntoView({ block: 'start', behavior: 'instant' });
}

/** Every page opens at its top, or at the command journal when a notice led there. */
function usePageEntry({ robotView }: Dashboard, page: Page, setPage: (page: Page) => void) {
  const workspace = useRef<HTMLDivElement>(null);
  const target = useRef<'journal' | undefined>(undefined);
  useLayoutEffect(() => {
    const content = workspace.current;
    if (!content) return;
    // The same content element changes between desktop overflow and document
    // scrolling. Browsers can restore its old offset when overflow returns.
    // Reset only on navigation, not on live snapshots or settings updates.
    content.scrollTo({ top: 0, behavior: 'instant' });
    window.scrollTo({ top: 0, behavior: 'instant' });
    const wanted = target.current;
    target.current = undefined;
    if (page === 'settings' && wanted === 'journal') focusCommandJournal(content);
  }, [page]);
  function openJournal() {
    if (page === 'settings') focusCommandJournal(workspace.current);
    else {
      target.current = 'journal';
      setPage('settings');
    }
    robotView.setNotice(undefined);
  }
  return { workspace, openJournal };
}

/** The service sends the robot's position often only while somebody looks at its map. */
function useMapVisibility(onScreen: boolean, setMapVisible: (visible: boolean) => void) {
  useEffect(() => {
    const sync = () => setMapVisible(onScreen && document.visibilityState === 'visible');
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, [onScreen, setMapVisible]);
}
