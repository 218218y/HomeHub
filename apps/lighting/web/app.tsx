import { ShortcutCard } from '../../../shared/ui/react/HomeShortcuts.tsx';
import { shortcutMode } from '../../../shared/ui/home-shortcuts.js';
import { useState } from 'react';
import type { Reading } from '../../../shared/ui/react/usePolling.ts';
import { AppHeader } from '../../../shared/ui/react/AppHeader.tsx';
import { jsonObject, viewOnlyPage } from '../../../shared/ui/react/device-client.ts';
import { ViewOnlyNote } from '../../../shared/ui/react/ViewOnlyNote.tsx';
import { usePageRole } from '../../../shared/ui/react/usePageRole.ts';
import {
  freshnessLabel,
  freshnessWarning,
  useDeviceFeed,
  useOperation,
  useTheme,
} from '../../../shared/ui/react/device-ui.tsx';
import { FloatingNotice, NoticeStack } from '../../../shared/ui/react/FloatingNotice.tsx';
import { Channels } from './Channels.tsx';
import { api, clock, connect, mount, overview, result } from './contracts.ts';
import type { Action, Overview, Profile, Rule, Schedule } from './contracts.ts';
import { LampShortcut } from './LampShortcut.tsx';
import { Profiles, icon } from './Profiles.tsx';
import { Schedules } from './Schedules.tsx';
import { Settings } from './Settings.tsx';
import { describe, usePreview } from './usePreview.ts';
import '../../../shared/ui/floating-notice.css';
import './app.css';

const tabs = { light: 'שליטה', profiles: 'פרופילים', schedules: 'תזמונים', settings: 'הגדרות' };
const tabPaths = {
  light: 'M4 7h16M4 17h16M9 4v6m6 4v6',
  profiles: 'm13 2-9 12h7l-1 8 10-12h-7z',
  schedules: 'M4 5h16v16H4zM8 3v4m8-4v4M4 10h16m-8 3v3l2 1',
  settings: 'M4 6h16M4 12h16M4 18h16M8 3v6m8 0v6m-6 0v6',
};
type Tab = keyof typeof tabs;
const statesRequiringReview = new Set([
  'missed',
  'offline',
  'busy',
  'partial',
  'unverified',
  'channel_off',
  'unknown',
  'conflict',
  'unsupported',
]);
export function App() {
  const feed = useDeviceFeed(connect, overview, 30000);
  const data = feed.value;
  const [tab, setTab] = useState<Tab>('light');
  const [profile, setProfile] = useState<Profile | null>();
  const [schedule, setSchedule] = useState<Schedule | null>();
  const [day, setDay] = useState<number>();
  const operation = useOperation();
  const { theme, setTheme } = useTheme();
  const { startPreview, stopPreview, settlePreview } = usePreview(operation);
  const current = feed.freshness === 'current';
  const readonly = Boolean(mount);
  const editDisabled = !current || operation.busy || readonly;
  usePageRole();
  const viewOnly = viewOnlyPage();
  const scheduleEditDisabled = !current || operation.busy || viewOnly;
  const liveUnavailable = !current || !data?.online || !data.device || operation.busy || data.pending;
  const liveDisabled = viewOnly || liveUnavailable;
  const state = data?.state ?? {};
  const latest = new Map<string, string>();
  for (const entry of data?.history ?? [])
    if (entry.schedule && !latest.has(entry.schedule)) latest.set(entry.schedule, entry.status);
  const pending = Array.from(latest.values()).filter(value => statesRequiringReview.has(value)).length;
  function closeProfile() {
    setProfile(undefined);
    stopPreview();
  }
  function changeTab(next: Tab) {
    if (tab === 'profiles' && next !== 'profiles') closeProfile();
    setTab(next);
  }
  function mutate(path: string, method: string, body: unknown, feedback: string) {
    return operation.perform(() => api(path, jsonObject, method, body), feedback);
  }
  function saveProfile(body: Omit<Profile, 'id'>) {
    void operation.perform(async () => {
      await settlePreview();
      await api('/profiles' + (profile?.id ? '/' + profile.id : ''), jsonObject, profile?.id ? 'PATCH' : 'POST', body);
      setProfile(undefined);
    }, 'הפרופיל נשמר');
  }
  async function saveSchedule(body: Rule) {
    if (
      await mutate(
        '/schedules' + (schedule?.id ? '/' + schedule.id : ''),
        schedule?.id ? 'PATCH' : 'POST',
        body,
        'התזמון נשמר',
      )
    ) {
      setSchedule(undefined);
    }
  }
  function applyLight(action: Action) {
    const device = data?.device;
    if (!device) return;
    void operation.perform(
      () => api('/devices/' + device.id + '/state', result, 'PATCH', action),
      describe,
      reply => reply.status !== 'verified',
    );
  }
  const applyProfile = (id: string) =>
    void operation.perform(
      () => api('/profiles/' + id + '/apply', result, 'POST'),
      describe,
      reply => reply.status !== 'verified',
    );
  const favorites = data?.profiles.filter(item => item.favorite) ?? [];
  const favoriteActions = favorites.length > 0 && (
    <div className="favorites" role="group" aria-label="פרופילים מועדפים">
      {favorites.map(item => (
        <button
          key={item.id}
          className="profile-button"
          disabled={liveDisabled}
          aria-pressed={data?.active_profile === item.id}
          onClick={() => applyProfile(item.id)}
        >
          <span aria-hidden="true">{icon[item.icon]}</span>
          <bdi>{item.name}</bdi>
        </button>
      ))}
    </div>
  );
  const activeProfile = data?.profiles.find(item => item.id === data.active_profile)?.name;
  const shortcut = shortcutMode();
  const customName = data?.name && data.name !== 'המנורה שלי' ? data.name : undefined;
  if (shortcut) {
    if (!data?.device || data.device.id !== shortcut)
      return <ShortcutCard name="תאורה" state={data ? 'המכשיר אינו זמין' : 'טוען…'} />;
    return (
      <LampShortcut
        data={data}
        viewOnly={viewOnly}
        unavailable={liveUnavailable}
        operation={operation}
        apply={applyLight}
      />
    );
  }
  return (
    <>
      <AppHeader
        title="תאורה"
        home={mount ? '/' : '/home'}
        theme={theme}
        toggleTheme={() => setTheme(theme === 'light' ? 'dark' : 'light')}
        subtitle={
          <span className="connection" data-online={current && data?.online === true} role="status">
            {current ? (data?.online ? 'מחובר' : 'לא זמין') : freshnessLabel(feed)}
          </span>
        }
      >
        <nav className="app-header-tabs" aria-label="מסכי תאורה">
          {Object.entries(tabs).map(([id, label]) => (
            <button type="button" key={id} aria-pressed={tab === id} onClick={() => changeTab(id as Tab)}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d={tabPaths[id as Tab]} />
              </svg>
              {label}
            </button>
          ))}
        </nav>
      </AppHeader>
      <main>
        <ViewOnlyNote />
        {tab === 'light' && (
          <Channels state={state} disabled={liveDisabled} favorites={favoriteActions} apply={applyLight} />
        )}
        {(customName || activeProfile || (tab !== 'light' && favoriteActions)) && (
          <div className="lamp-summary">
            {(customName || activeProfile) && (
              <div className="lamp-heading">
                {customName && <h2 dir="auto">{customName}</h2>}
                {activeProfile && <p id="active-profile">{activeProfile}</p>}
              </div>
            )}
            {tab !== 'light' && favoriteActions}
          </div>
        )}
        {tab === 'light' && (
          <>
            <p>
              {data?.schedules.find(item => item.enabled && item.next)?.next
                ? 'התזמון הבא · ' + clock.format(data.schedules.find(item => item.enabled && item.next)!.next! * 1000)
                : ''}
            </p>
          </>
        )}
        {tab === 'profiles' && (
          <Profiles
            data={data}
            loading={freshnessLabel(feed)}
            current={current}
            liveDisabled={liveDisabled}
            readonly={readonly}
            editDisabled={editDisabled}
            profile={profile}
            edit={setProfile}
            apply={applyProfile}
            mutate={mutate}
            close={closeProfile}
            save={saveProfile}
            preview={startPreview}
          />
        )}
        {tab === 'schedules' && (
          <Schedules
            data={data}
            disabled={scheduleEditDisabled}
            day={day}
            showDay={setDay}
            schedule={schedule}
            edit={setSchedule}
            mutate={mutate}
            save={body => void saveSchedule(body)}
          />
        )}
        {tab === 'settings' && (
          <Settings
            data={data}
            viewOnly={viewOnly}
            liveUnavailable={liveUnavailable}
            readonly={readonly}
            editDisabled={editDisabled}
            operation={operation}
            mutate={mutate}
          />
        )}
      </main>
      <Notices feed={feed} data={data} pending={pending} changeTab={changeTab} operation={operation} />
    </>
  );
}

function Notices({
  feed,
  data,
  pending,
  changeTab,
  operation,
}: {
  feed: Reading<Overview>;
  data: Overview | undefined;
  pending: number;
  changeTab: (next: 'light' | 'profiles' | 'schedules' | 'settings') => void;
  operation: ReturnType<typeof useOperation>;
}) {
  return (
    <NoticeStack>
      <FloatingNotice kind="warning" message={freshnessWarning(feed)} />
      <FloatingNotice
        kind="warning"
        message={
          data?.health.components.scheduler?.state && data.health.components.scheduler.state !== 'running'
            ? 'מנוע התזמונים אינו פעיל כרגע.'
            : undefined
        }
      />
      <FloatingNotice
        kind="warning"
        message={pending > 0 ? `${pending} ביצועי תזמון דורשים בדיקה` : undefined}
        action={{ label: 'לתזמונים', run: () => changeTab('schedules') }}
      />
      <FloatingNotice
        id="notice"
        message={operation.notice}
        kind={operation.important ? 'warning' : 'success'}
        onDismiss={() => operation.setNotice('')}
      />
    </NoticeStack>
  );
}
