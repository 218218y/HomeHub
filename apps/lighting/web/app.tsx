import { HomeShortcutSettings, ShortcutCard } from '../../../shared/ui/react/HomeShortcuts.tsx';
import { shortcutMode } from '../../../shared/ui/home-shortcuts.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AppHeader } from '../../../shared/ui/react/AppHeader.tsx';
import { downloadJson, jsonObject, viewOnlyPage } from '../../../shared/ui/react/device-client.ts';
import { ViewOnlyNote } from '../../../shared/ui/react/ViewOnlyNote.tsx';
import { usePageRole } from '../../../shared/ui/react/usePageRole.ts';
import { freshnessLabel, useDeviceFeed, useOperation, useTheme } from '../../../shared/ui/react/device-ui.tsx';
import { StatusLine } from '../../../shared/ui/react/StatusLine.tsx';
import { FloatingNotice, NoticeStack } from '../../../shared/ui/react/FloatingNotice.tsx';
import {
  api,
  actions,
  clock,
  colorNumber,
  connect,
  hex,
  mount,
  overview,
  result,
  status,
  timer,
  weekdays,
} from './contracts.ts';
import type { Action, LampState, Profile, Result, Rule, Schedule, Timer } from './contracts.ts';
import { ProfileEditor, ScheduleEditor, rulePayload } from './Editors.tsx';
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
type LivePreview = { closed: boolean; token?: string; restoring?: Promise<Result> };
const icon: Record<string, string> = { sun: '☀', moon: '☾', work: '◇', color: '◉' };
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
const fieldNames: Record<string, string> = {
  main_power: 'הפעלה ראשית',
  main_night: 'מצב לילה',
  main_brightness: 'בהירות ראשית',
  main_kelvin: 'גוון ראשי',
  ambient_power: 'הפעלת הילה',
  ambient_brightness: 'בהירות הילה',
  ambient_kelvin: 'גוון הילה',
  ambient_rgb: 'צבע הילה',
  ambient_hue: 'גוון הילה',
  ambient_saturation: 'רוויה',
};
function Slider({
  label,
  min,
  max,
  value,
  suffix,
  disabled,
  apply,
}: {
  label: string;
  min: number;
  max: number;
  value?: number;
  suffix: string;
  disabled: boolean;
  apply: (value: number) => void;
}) {
  const [draft, setDraft] = useState<number>();
  const shown = draft ?? value;
  function commit() {
    if (draft !== undefined && draft !== value) apply(draft);
    setDraft(undefined);
  }
  return (
    <label className="slider">
      {label} <output>{shown === undefined ? '—' : shown + suffix}</output>
      <input
        dir="ltr"
        className="range"
        type="range"
        min={min}
        max={max}
        value={shown ?? min}
        disabled={disabled}
        onChange={e => setDraft(e.currentTarget.valueAsNumber)}
        onPointerUp={commit}
        onPointerCancel={() => setDraft(undefined)}
        onKeyUp={commit}
        onBlur={commit}
      />
    </label>
  );
}

function Channels({
  state,
  disabled,
  apply,
  favorites,
}: {
  state: LampState;
  disabled: boolean;
  apply: (action: Action) => void;
  favorites: ReactNode;
}) {
  const color = hex(state.ambient_rgb ?? 15494281);
  const [draft, setDraft] = useState<string>();
  const [transition, setTransition] = useState(0);
  const colorPicker = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const picker = colorPicker.current;
    if (!picker) return;
    function commit() {
      if (!picker || picker.disabled) return;
      apply({ ambient_rgb: colorNumber(picker.value), transition_ms: transition });
      setDraft(undefined);
    }
    picker.addEventListener('change', commit);
    return () => picker.removeEventListener('change', commit);
  }, [apply, transition]);
  const write = (action: Action) => apply({ ...action, transition_ms: transition });
  return (
    <>
      <div className="lighting-toolbar">
        <div className="power-actions" role="group" aria-label="מצבי תאורה">
          {(
            [
              ['on', 'הדלקת הכול'],
              ['off', 'כיבוי הכול'],
              ['main', 'ראשית בלבד'],
              ['ambient', 'הילה בלבד'],
            ] as const
          ).map(([key, text]) => (
            <button
              key={key}
              disabled={disabled}
              className={key === 'on' ? 'primary' : undefined}
              onClick={() => write(actions[key]!)}
            >
              {text}
            </button>
          ))}
        </div>
        {favorites}
      </div>
      <div className="channels">
        <article className="panel channel">
          <div className="section-head">
            <h2>תאורה ראשית</h2>
            <button
              disabled={disabled || state.main_power === undefined}
              aria-pressed={state.main_power ?? false}
              onClick={() => write({ main_power: !state.main_power })}
            >
              {state.main_power ? 'כיבוי' : 'הדלקה'}
            </button>
          </div>
          <Slider
            label="עוצמה ראשית"
            min={1}
            max={100}
            value={state.main_brightness}
            suffix="%"
            disabled={disabled || !state.main_power}
            apply={main_brightness => write({ main_brightness })}
          />
          <Slider
            label="גוון לבן ראשי"
            min={2700}
            max={6500}
            value={state.main_kelvin}
            suffix="K"
            disabled={disabled || !state.main_power || Boolean(state.main_night)}
            apply={main_kelvin => write({ main_kelvin })}
          />
          <div className="segmented">
            {[false, true].map(night => (
              <button
                key={String(night)}
                disabled={disabled || !state.main_power}
                aria-pressed={night === state.main_night}
                onClick={() => write({ main_night: night })}
              >
                {night ? 'תאורת לילה' : 'תאורת יום'}
              </button>
            ))}
          </div>
        </article>
        <article className="panel channel">
          <div className="section-head">
            <h2>הילה אחורית</h2>
            <button
              disabled={disabled || state.ambient_power === undefined}
              aria-pressed={state.ambient_power ?? false}
              onClick={() => write({ ambient_power: !state.ambient_power })}
            >
              {state.ambient_power ? 'כיבוי' : 'הדלקה'}
            </button>
          </div>
          <Slider
            label="עוצמת הילה"
            min={1}
            max={100}
            value={state.ambient_brightness}
            suffix="%"
            disabled={disabled || !state.ambient_power}
            apply={ambient_brightness => write({ ambient_brightness })}
          />
          <form
            className="color-row"
            onSubmit={e => {
              e.preventDefault();
              write({ ambient_rgb: colorNumber(draft ?? color) });
              setDraft(undefined);
            }}
          >
            <label>
              צבע ההילה
              <input
                ref={colorPicker}
                type="color"
                value={draft && /^#[0-9a-f]{6}$/i.test(draft) ? draft : color}
                disabled={disabled || !state.ambient_power}
                onChange={e => setDraft(e.target.value)}
              />
            </label>
            <label>
              צבע HEX
              <input
                value={draft ?? color}
                dir="ltr"
                maxLength={7}
                required
                pattern="#[0-9a-fA-F]{6}"
                disabled={disabled || !state.ambient_power}
                onChange={e => setDraft(e.target.value)}
              />
            </label>
            <button disabled={disabled || !state.ambient_power}>החל צבע</button>
          </form>
          <Slider
            label="רוויה"
            min={0}
            max={100}
            value={state.ambient_saturation}
            suffix="%"
            disabled={disabled || !state.ambient_power}
            apply={ambient_saturation => write({ ambient_saturation, ambient_hue: state.ambient_hue ?? 0 })}
          />
          <Slider
            label="גוון לבן של ההילה"
            min={2700}
            max={6500}
            value={state.ambient_kelvin}
            suffix="K"
            disabled={disabled || !state.ambient_power}
            apply={ambient_kelvin => write({ ambient_kelvin })}
          />
        </article>
      </div>
      <label>
        מעבר ידני{' '}
        <select value={transition} onChange={event => setTransition(Number(event.target.value))}>
          <option value={0}>מיידי</option>
          <option value={500}>חצי שנייה</option>
          <option value={1000}>שנייה</option>
          <option value={2500}>2.5 שניות</option>
        </select>
      </label>
    </>
  );
}

function NativeTimer({
  id,
  enabled,
  writable,
  operation,
}: {
  id: string;
  enabled: boolean;
  writable: boolean;
  operation: ReturnType<typeof useOperation>;
}) {
  const [deadline, setDeadline] = useState<number | null>();
  const [now, setNow] = useState(() => performance.now());
  const revision = useRef(0);
  const writing = useRef(false);
  const resumeAfterWrite = useRef<(() => void) | undefined>(undefined);
  function observe(reply: Timer) {
    const observed = performance.now();
    setNow(observed);
    setDeadline(!reply.verified ? undefined : reply.timers[0] ? observed + reply.timers[0].delay * 60_000 : null);
  }
  useEffect(() => {
    setDeadline(undefined);
    if (!enabled) return;
    let request: AbortController | undefined;
    function refresh() {
      if (document.hidden) return;
      if (writing.current) {
        resumeAfterWrite.current = refresh;
        return;
      }
      request?.abort();
      request = new AbortController();
      const reading = ++revision.current;
      void api('/devices/' + id + '/timer', timer, 'GET', undefined, request.signal)
        .then(reply => {
          if (reading === revision.current) observe(reply);
        })
        .catch(() => {
          if (reading === revision.current) setDeadline(undefined);
        });
    }
    let offset = Date.now() - performance.now();
    function resume() {
      offset = Date.now() - performance.now();
      ++revision.current;
      request?.abort();
      setDeadline(undefined);
      refresh();
    }
    refresh();
    const poll = setInterval(refresh, 60_000);
    const tick = setInterval(() => {
      const current = performance.now();
      // A suspended monotonic clock and a wall-clock correction both require a device read.
      if (Math.abs(Date.now() - current - offset) > 2000) resume();
      else setNow(current);
    }, 1000);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps -- A counter, not a node: the cleanup must raise its newest value.
      ++revision.current;
      resumeAfterWrite.current = undefined;
      request?.abort();
      clearInterval(poll);
      clearInterval(tick);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', resume);
    };
  }, [id, enabled]);
  function readOrSet(minutes?: number | null) {
    void operation.perform(
      async () => {
        const command = ++revision.current;
        writing.current = true;
        setDeadline(undefined);
        try {
          const reply = await api(
            '/devices/' + id + '/timer',
            timer,
            minutes === undefined ? 'GET' : 'POST',
            minutes === undefined ? undefined : { minutes },
          );
          if (command === revision.current) observe(reply);
          return reply;
        } finally {
          writing.current = false;
          const resume = resumeAfterWrite.current;
          resumeAfterWrite.current = undefined;
          resume?.();
        }
      },
      reply => (reply.verified ? 'מצב הטיימר נקרא מההתקן' : 'הטיימר המבוקש טרם אומת'),
      reply => !reply.verified,
    );
  }
  const remaining = deadline ? Math.ceil((deadline - now) / 60_000) : 0;
  return (
    <>
      <p role="status">
        {!enabled
          ? 'הטיימר בהתקן אינו זמין'
          : deadline === undefined
            ? 'מצב הטיימר טרם נקרא'
            : deadline === null
              ? 'אין טיימר כיבוי בהתקן'
              : remaining > 0
                ? 'כ־' + remaining + ' דקות לטיימר בהתקן'
                : 'מועד הכיבוי המשוער הגיע · נדרשת קריאה'}
      </p>
      <form
        className="inline"
        onSubmit={e => {
          e.preventDefault();
          readOrSet(Number(new FormData(e.currentTarget).get('minutes')));
        }}
      >
        <fieldset disabled={!enabled || operation.busy} className="inline">
          <label>
            טיימר כיבוי פנימי בדקות{' '}
            <input type="number" name="minutes" min="1" max="60" defaultValue="30" required disabled={!writable} />
          </label>
          <button disabled={!writable}>הפעל טיימר</button>
          <button type="button" onClick={() => readOrSet()}>
            בדיקת טיימר
          </button>
          <button type="button" disabled={!writable} onClick={() => readOrSet(null)}>
            בטל טיימר
          </button>
        </fieldset>
      </form>
    </>
  );
}

export function App() {
  const feed = useDeviceFeed(connect, overview, 30000);
  const data = feed.value;
  const [tab, setTab] = useState<Tab>('light');
  const [profile, setProfile] = useState<Profile | null>();
  const [schedule, setSchedule] = useState<Schedule | null>();
  const [day, setDay] = useState<number>();
  const operation = useOperation();
  const { theme, setTheme } = useTheme();
  const preview = useRef<LivePreview | undefined>(undefined);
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
  const describe = (reply: { status: string; unverified_fields?: string[] }) =>
    (status[reply.status] ?? reply.status) +
    (reply.unverified_fields?.length
      ? ' · לא אומתו ' + reply.unverified_fields.map(key => fieldNames[key] ?? key).join(', ')
      : '');
  const restored = (reply: Result) => (reply.status === 'verified' ? 'מצב התאורה הקודם שוחזר' : describe(reply));
  function endPreview(demo: LivePreview | undefined) {
    if (!demo) return;
    demo.closed = true;
    if (!demo.token) return;
    return (demo.restoring ??= api('/preview/' + encodeURIComponent(demo.token), result, 'DELETE')
      .then(reply => {
        delete demo.token;
        return reply;
      })
      .catch(error => {
        delete demo.restoring;
        throw error;
      }));
  }
  function closeProfile() {
    setProfile(undefined);
    const demo = preview.current;
    void endPreview(demo)
      ?.then(reply => {
        if (preview.current === demo) operation.setNotice(restored(reply), reply.status !== 'verified');
      })
      .catch(error => {
        if (preview.current === demo)
          operation.setNotice(error instanceof Error ? error.message : 'שחזור התאורה לא אומת', true);
      });
  }
  function changeTab(next: Tab) {
    if (tab === 'profiles' && next !== 'profiles') closeProfile();
    setTab(next);
  }
  function startPreview(action: Action) {
    void operation.perform(
      async () => {
        const previous = preview.current;
        const demo: LivePreview = { closed: false };
        preview.current = demo;
        try {
          await endPreview(previous);
        } catch (error) {
          preview.current = previous;
          throw error;
        }
        if (demo.closed) return { message: '', important: false };

        const reply = await api('/preview', result, 'POST', action);
        if (reply.token) demo.token = reply.token;
        if (demo.closed) {
          const canceled = await endPreview(demo);
          return {
            message: canceled ? restored(canceled) : '',
            important: Boolean(canceled && canceled.status !== 'verified'),
          };
        }
        return { message: reply.token ? 'התצוגה החיה פעילה לדקה' : describe(reply), important: !reply.token };
      },
      reply => reply.message,
      reply => reply.important,
    );
  }
  function mutate(path: string, method: string, body: unknown, feedback: string) {
    return operation.perform(() => api(path, jsonObject, method, body), feedback);
  }
  function saveProfile(body: Omit<Profile, 'id'>) {
    void operation.perform(async () => {
      await endPreview(preview.current);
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
    const apply = (action: Action) =>
      void operation.perform(
        () => api('/devices/' + data.device!.id + '/state', result, 'PATCH', action),
        describe,
        reply => reply.status !== 'verified',
      );
    return (
      <ShortcutCard
        name={data.name}
        className="lighting-shortcut"
        state={
          viewOnly
            ? 'צפייה בלבד'
            : liveUnavailable && !operation.busy
              ? 'לא זמין / ממתין'
              : operation.busy
                ? 'מבצע…'
                : state.main_power || state.ambient_power
                  ? 'דולק'
                  : state.main_power === false && state.ambient_power === false
                    ? 'כבוי'
                    : 'מחובר'
        }
        notice={operation.notice}
        icon={
          <span
            className="shortcut-lamp"
            data-on={state.main_power || state.ambient_power ? 'true' : 'false'}
            aria-hidden="true"
          />
        }
      >
        <div className="shortcut-light-channels">
          {typeof state.main_power === 'boolean' && (
            <section className="channel shortcut-light-channel">
              <div className="section-head">
                <h2>תאורה ראשית</h2>
                <button
                  disabled={liveDisabled}
                  aria-pressed={state.main_power}
                  onClick={() => apply({ main_power: !state.main_power })}
                >
                  {state.main_power ? 'כיבוי' : 'הדלקה'}
                </button>
              </div>
              {typeof state.main_brightness === 'number' && (
                <Slider
                  label="עוצמה ראשית"
                  min={1}
                  max={100}
                  value={state.main_brightness}
                  suffix="%"
                  disabled={liveDisabled || !state.main_power}
                  apply={main_brightness => apply({ main_brightness })}
                />
              )}
            </section>
          )}
          {typeof state.ambient_power === 'boolean' && (
            <section className="channel shortcut-light-channel">
              <div className="section-head">
                <h2>הילה אחורית</h2>
                <button
                  disabled={liveDisabled}
                  aria-pressed={state.ambient_power}
                  onClick={() => apply({ ambient_power: !state.ambient_power })}
                >
                  {state.ambient_power ? 'כיבוי' : 'הדלקה'}
                </button>
              </div>
              {typeof state.ambient_brightness === 'number' && (
                <Slider
                  label="עוצמת הילה"
                  min={1}
                  max={100}
                  value={state.ambient_brightness}
                  suffix="%"
                  disabled={liveDisabled || !state.ambient_power}
                  apply={ambient_brightness => apply({ ambient_brightness })}
                />
              )}
            </section>
          )}
        </div>
      </ShortcutCard>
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
          <Channels
            state={state}
            disabled={liveDisabled}
            favorites={favoriteActions}
            apply={action =>
              data?.device &&
              void operation.perform(
                () => api('/devices/' + data.device!.id + '/state', result, 'PATCH', action),
                describe,
                reply => reply.status !== 'verified',
              )
            }
          />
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
          <section className="screen">
            <article className="panel">
              <div className="section-head">
                <h2 data-page-entry>פרופילים</h2>
                <button className="primary" disabled={editDisabled} onClick={() => setProfile(null)}>
                  פרופיל חדש
                </button>
              </div>
              <form
                className="inline"
                onSubmit={async event => {
                  event.preventDefault();
                  const form = event.currentTarget;
                  if (
                    await mutate(
                      '/profiles/capture',
                      'POST',
                      { name: new FormData(form).get('name') },
                      'מצב התאורה נשמר',
                    )
                  )
                    form.reset();
                }}
              >
                <label>
                  שמירת המצב הנוכחי
                  <input name="name" placeholder="שם הפרופיל" required maxLength={80} />
                </label>
                <button disabled={liveDisabled || readonly}>שמור מצב</button>
              </form>
              <StatusLine>
                {data
                  ? !data.profiles.length && (current ? 'אין פרופילים שמורים.' : 'לא ניתן לאמת את רשימת הפרופילים.')
                  : freshnessLabel(feed)}
              </StatusLine>
              <div className="rows">
                {data?.profiles.map(item => (
                  <div className="row" key={item.id}>
                    <button className="profile-button" disabled={liveDisabled} onClick={() => applyProfile(item.id)}>
                      {icon[item.icon]} <bdi>{item.name}</bdi>
                    </button>
                    <div className="row-actions">
                      <button disabled={editDisabled} onClick={() => setProfile(item)}>
                        ערוך
                      </button>
                      <button
                        disabled={editDisabled}
                        onClick={() => setProfile({ ...item, id: '', name: item.name.slice(0, 69) + ' · עותק' })}
                      >
                        שכפל
                      </button>
                      <button
                        disabled={editDisabled}
                        onClick={() =>
                          void mutate(
                            '/profiles/' + item.id,
                            'PATCH',
                            { name: item.name, icon: item.icon, action: item.action, favorite: !item.favorite },
                            'הפרופיל עודכן',
                          )
                        }
                      >
                        {item.favorite ? 'הסר ממועדפים' : 'הוסף למועדפים'}
                      </button>
                      <button
                        disabled={editDisabled}
                        onClick={() => {
                          if (confirm('למחוק את הפרופיל ״' + item.name + '״?'))
                            void mutate('/profiles/' + item.id, 'DELETE', undefined, 'הפרופיל נמחק');
                        }}
                      >
                        מחק
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </article>
            {profile !== undefined && (
              <ProfileEditor
                key={profile?.id ?? 'new'}
                existing={profile ?? undefined}
                state={state}
                busy={editDisabled}
                canPreview={!liveDisabled && !readonly}
                close={closeProfile}
                save={saveProfile}
                preview={startPreview}
              />
            )}
          </section>
        )}
        {tab === 'schedules' && (
          <section className="screen">
            <article className="panel">
              <div className="section-head">
                <div>
                  <h2 data-page-entry>תזמונים</h2>
                  <p>שעון ישראל · דורש שרת HomeHub פעיל. בבית מסונכרן מספיק מחשב מאושר אחד עם גישה למנורה.</p>
                </div>
                <button className="primary" disabled={scheduleEditDisabled} onClick={() => setSchedule(null)}>
                  תזמון חדש
                </button>
              </div>
              <div className="schedule-week">
                {[6, 0, 1, 2, 3, 4, 5].map(index => (
                  <button
                    key={index}
                    aria-pressed={day === index}
                    onClick={() => setDay(day === index ? undefined : index)}
                  >
                    {weekdays[index]} ·{' '}
                    {data?.schedules.filter(item => item.kind !== 'once' && item.enabled && item.days.includes(index))
                      .length ?? 0}
                  </button>
                ))}
              </div>
              <div className="rows">
                {data?.schedules
                  .filter(item => day === undefined || (item.kind !== 'once' && item.days.includes(day)))
                  .map(item => (
                    <div className="row" key={item.id}>
                      <div>
                        <strong>{item.name}</strong>
                        <p>
                          {item.kind !== 'once' && item.days.map(index => weekdays[index]).join(' ') + ' · '}
                          {item.enabled ? (item.next ? clock.format(item.next * 1000) : 'ללא מועד קרוב') : 'מושהה'}
                          {item.profile && ' · ' + (data.profiles.find(p => p.id === item.profile)?.name ?? '')}
                          {item.source === 'shared'
                            ? ' · מסונכרן'
                            : item.source === 'pending'
                              ? ' · ממתין לסנכרון'
                              : item.source === 'conflict'
                                ? ' · התנגשות עריכה'
                                : ''}
                        </p>
                      </div>
                      <div className="row-actions">
                        <button disabled={scheduleEditDisabled} onClick={() => setSchedule(item)}>
                          ערוך
                        </button>
                        <button
                          disabled={scheduleEditDisabled}
                          onClick={() => setSchedule({ ...item, id: '', name: item.name.slice(0, 69) + ' · עותק' })}
                        >
                          שכפל
                        </button>
                        <button
                          disabled={scheduleEditDisabled}
                          onClick={() =>
                            void mutate(
                              '/schedules/' + item.id,
                              'PATCH',
                              { ...rulePayload(item), enabled: !item.enabled, paused_until: null },
                              'התזמון עודכן',
                            )
                          }
                        >
                          {item.enabled ? 'השהה' : 'חדש'}
                        </button>
                        <button
                          disabled={scheduleEditDisabled || (!item.next && !item.skipping)}
                          onClick={() =>
                            void mutate('/schedules/' + item.id + '/skip', 'POST', undefined, 'התזמון עודכן')
                          }
                        >
                          {item.skipping ? 'בטל דילוג' : 'דלג על הבא'}
                        </button>
                        <button
                          disabled={scheduleEditDisabled}
                          onClick={() => {
                            if (confirm('למחוק את התזמון ״' + item.name + '״?'))
                              void mutate('/schedules/' + item.id, 'DELETE', undefined, 'התזמון נמחק');
                          }}
                        >
                          מחק
                        </button>
                      </div>
                    </div>
                  ))}
              </div>
              <details>
                <summary>היסטוריית ביצועים</summary>
                <ul>
                  {data?.history.map(item => (
                    <li key={item.id}>
                      {item.name} · {clock.format(item.time * 1000)} · {status[item.status] ?? item.status}
                    </li>
                  ))}
                </ul>
              </details>
            </article>
            {schedule !== undefined && (
              <ScheduleEditor
                key={schedule?.id ?? 'new'}
                existing={schedule ?? undefined}
                profiles={data?.profiles ?? []}
                busy={scheduleEditDisabled}
                save={body => void saveSchedule(body)}
                close={() => setSchedule(undefined)}
              />
            )}
          </section>
        )}
        {tab === 'settings' && (
          <section className="panel">
            <h2>הגדרות</h2>
            <HomeShortcutSettings devices={data?.device ? [{ id: data.device.id, name: data.name }] : []} />
            <p>
              {data?.device
                ? [data.device.model, 'קושחה ' + data.device.firmware, data.device.ip].join(' · ')
                : 'ממתין לזיהוי המנורה'}
            </p>
            <form
              className="inline"
              onSubmit={e => {
                e.preventDefault();
                if (data?.device)
                  void mutate(
                    '/devices/' + data.device.id + '/name',
                    'PATCH',
                    { name: new FormData(e.currentTarget).get('name') },
                    'השם נשמר',
                  );
              }}
            >
              <label>
                שם המנורה
                <input key={data?.name} name="name" required maxLength={80} defaultValue={data?.name} />
              </label>
              <button disabled={editDisabled || !data?.device}>שינוי שם</button>
            </form>
            <form
              className="inline"
              onSubmit={e => {
                e.preventDefault();
                const address = String(new FormData(e.currentTarget).get('address') ?? '').trim();
                void operation.perform(
                  () => api('/discovery', jsonObject, 'POST', address ? { address } : {}),
                  reply =>
                    reply.discovered ? 'החיפוש הושלם' : 'לא התקבלה תשובת גילוי. בדקו את LAN Control ואת כתובת המנורה.',
                );
              }}
            >
              <label>
                כתובת IP אופציונלית
                <input name="address" dir="ltr" maxLength={15} inputMode="decimal" />
              </label>
              <button disabled={editDisabled}>גילוי מנורה</button>
            </form>
            <div className="split-buttons">
              <button
                onClick={() =>
                  downloadJson('lighting-diagnostics.json', {
                    ...data,
                    profiles: undefined,
                    schedules: undefined,
                    history: undefined,
                  })
                }
              >
                דוח אבחון
              </button>
              <button
                disabled={readonly}
                onClick={() =>
                  void operation.perform(async () =>
                    downloadJson('lighting-backup.json', await api('/backup', jsonObject)),
                  )
                }
              >
                ייצוא גיבוי
              </button>
              <label>
                ייבוא גיבוי{' '}
                <input
                  type="file"
                  accept=".json,application/json"
                  disabled={editDisabled}
                  onChange={e => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (!file || !confirm('להחליף פרופילים ותזמונים מקומיים בנתוני הגיבוי?')) return;
                    void operation.perform(async () => {
                      if (file.size > 256 * 1024) throw new Error('קובץ הגיבוי גדול מדי');
                      await api('/backup', jsonObject, 'POST', JSON.parse(await file.text()));
                    }, 'הגיבוי שוחזר');
                  }}
                />
              </label>
            </div>
            <details>
              <summary>טיימר בהתקן וברירת מחדל</summary>
              {data?.device && (
                <NativeTimer
                  key={data.device.id}
                  id={data.device.id}
                  writable={!viewOnly}
                  enabled={!liveUnavailable && data.device.commands.includes('cron_get')}
                  operation={operation}
                />
              )}
              <button
                disabled={
                  liveDisabled ||
                  readonly ||
                  !data?.device?.commands.some(item => item === 'set_default' || item === 'bg_set_default')
                }
                onClick={() => {
                  if (data?.device && confirm('לשמור בהתקן את מצב הערוצים הדולקים לאחר חזרת החשמל?'))
                    void operation.perform(
                      () => api('/devices/' + data.device!.id + '/power-on-default', result, 'POST'),
                      describe,
                    );
                }}
              >
                שמור מצב כברירת מחדל בהתקן
              </button>
            </details>
            <details>
              <summary>פרופילים ותזמונים מהאפליקציה המקורית</summary>
              <p>
                אפשר להפעיל פרופיל באפליקציה המקורית ולשמור את המצב כאן. תזמונים מקוריים מנוהלים באפליקציה שבה נוצרו.
              </p>
            </details>
          </section>
        )}
      </main>
      <NoticeStack>
        <FloatingNotice
          kind="warning"
          message={feed.freshness === 'stale' || feed.freshness === 'unavailable' ? freshnessLabel(feed) : undefined}
        />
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
    </>
  );
}
