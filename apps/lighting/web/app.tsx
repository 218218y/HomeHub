import { useState } from 'react';
import { useScheduleRequest } from '../../../shared/ui/react/schedule-link.ts';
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
import { nearTime } from '../../../shared/ui/react/near-time.ts';
import { FloatingNotice, NoticeStack } from '../../../shared/ui/react/FloatingNotice.tsx';
import { Control } from './Control.tsx';
import { api, connect, mount, overview, result } from './contracts.ts';
import type { Action, Overview, Profile, Rule, Schedule } from './contracts.ts';
import { Icon } from './icons.tsx';
import { ProfileButton, Profiles } from './Profiles.tsx';
import { Schedules } from './Schedules.tsx';
import { Settings } from './Settings.tsx';
import { describe, usePreview } from './usePreview.ts';
import '../../../shared/ui/floating-notice.css';
import './app.css';

const tabs = { light: 'שליטה', profiles: 'פרופילים', schedules: 'תזמונים', settings: 'הגדרות' };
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
  const [tab, setTab] = useState<Tab>(() =>
    /^#schedules(?:\?|$)/.test(globalThis.location?.hash ?? '') ? 'schedules' : 'light',
  );
  const [profile, setProfile] = useState<Profile | null>();
  const [schedule, setSchedule] = useState<Schedule | null>();
  const [day, setDay] = useState<number>();
  const operation = useOperation();
  const { theme, setTheme } = useTheme();
  const { startPreview, stopPreview, settlePreview } = usePreview(operation);
  const current = feed.freshness === 'current';
  usePageRole();
  const viewOnly = viewOnlyPage();
  const editDisabled = !current || operation.busy || viewOnly;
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
  const { scheduleQuery, resetScheduleRequest } = useScheduleRequest();
  async function saveSchedule(body: Rule) {
    if (
      await mutate(
        '/schedules' + (schedule?.id ? '/' + schedule.id : '') + scheduleQuery(body, schedule ?? undefined),
        schedule?.id ? 'PATCH' : 'POST',
        body,
        'התזמון נשמר',
      )
    ) {
      resetScheduleRequest();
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
  const next = data?.schedules.reduce<number | undefined>(
    (first, item) => (item.enabled && item.next && !(first && first < item.next) ? item.next : first),
    undefined,
  );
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
              <Icon name={id as Tab} />
              {label}
            </button>
          ))}
        </nav>
      </AppHeader>
      <main data-busy={current && (operation.busy || data?.pending === true)}>
        <ViewOnlyNote />
        {tab === 'light' && (
          <Control
            name={data?.name ?? 'המנורה שלי'}
            profile={data?.profiles.find(item => item.id === data.active_profile)?.name}
            state={state}
            disabled={liveDisabled}
            pending={operation.busy}
            apply={applyLight}
            next={next === undefined ? undefined : nearTime(next * 1000)}
            favorites={
              favorites.length > 0 && (
                <div className="favorites" role="group" aria-label="פרופילים מועדפים">
                  {favorites.map(item => (
                    <ProfileButton
                      key={item.id}
                      profile={item}
                      active={data?.active_profile === item.id}
                      disabled={liveDisabled}
                      apply={applyProfile}
                    />
                  ))}
                </div>
              )
            }
          />
        )}
        {tab === 'profiles' && (
          <Profiles
            data={data}
            loading={freshnessLabel(feed)}
            current={current}
            liveDisabled={liveDisabled}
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
            disabled={editDisabled}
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
        message={
          pending > 1 ? `${pending} ביצועי תזמון דורשים בדיקה` : pending ? 'ביצוע תזמון אחד דורש בדיקה' : undefined
        }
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
