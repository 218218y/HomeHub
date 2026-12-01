import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AppHeader } from '../../../shared/ui/react/AppHeader.tsx';
import { downloadJson, jsonObject } from '../../../shared/ui/react/device-client.ts';
import { freshnessLabel, useDeviceFeed, useOperation, useTheme } from '../../../shared/ui/react/device-ui.tsx';
import { api, actions, clock, colorNumber, connect, hex, mount, overview, result, status, timer, weekdays } from './contracts.ts';
import type { Action, LampState, Profile, Result, Rule, Schedule } from './contracts.ts';
import { ProfileEditor, ScheduleEditor, rulePayload } from './Editors.tsx';
import './app.css';

const tabs = { light: 'שליטה', profiles: 'פרופילים', schedules: 'תזמונים', settings: 'הגדרות' };
type Tab = keyof typeof tabs;
type LivePreview = { closed: boolean; token?: string; restoring?: Promise<Result> };
const icon: Record<string, string> = { sun: '☀', moon: '☾', work: '◇', color: '◉' };
const statesRequiringReview = new Set(['missed', 'offline', 'busy', 'partial', 'unverified', 'channel_off', 'unknown', 'conflict', 'unsupported']);
const fieldNames: Record<string, string> = {
  main_power: 'הפעלה ראשית', main_night: 'מצב לילה', main_brightness: 'בהירות ראשית', main_kelvin: 'גוון ראשי',
  ambient_power: 'הפעלת הילה', ambient_brightness: 'בהירות הילה', ambient_kelvin: 'גוון הילה',
  ambient_rgb: 'צבע הילה', ambient_hue: 'גוון הילה', ambient_saturation: 'רוויה',
};
const temperature = (value = 3900) => 'hsl(' + Math.max(25, Math.min(48, 25 + (value - 2700) / 165)) + ' 86% 76%)';

function appearance(state: LampState): React.CSSProperties {
  const ambient = state.ambient_mode === 2 ? temperature(state.ambient_kelvin) : state.ambient_mode === 3
    ? `hsl(${state.ambient_hue ?? 0} ${state.ambient_saturation ?? 0}% 64%)` : hex(state.ambient_rgb ?? 15559817);
  return { '--ambient': ambient, '--ambient-intensity': state.ambient_power ? .18 + (state.ambient_brightness ?? 35) / 100 : 0,
    '--main-color': state.main_power ? temperature(state.main_kelvin) : '#81786c',
    '--main-intensity': state.main_power ? .3 + (state.main_brightness ?? 40) / 148 : .13 } as React.CSSProperties;
}

function Slider({ label, min, max, value, suffix, disabled, apply }: {
  label: string; min: number; max: number; value?: number; suffix: string; disabled: boolean; apply: (value: number) => void;
}) {
  const [draft, setDraft] = useState<number>();
  const shown = draft ?? value;
  function commit() {
    if (draft !== undefined && draft !== value) apply(draft);
    setDraft(undefined);
  }
  return <label className="slider">{label} <output>{shown === undefined ? '—' : shown + suffix}</output>
    <input dir="ltr" className="range" type="range" min={min} max={max} value={shown ?? min} disabled={disabled}
      onChange={e => setDraft(e.currentTarget.valueAsNumber)} onPointerUp={commit} onPointerCancel={() => setDraft(undefined)}
      onKeyUp={commit} onBlur={commit} />
  </label>;
}

function Channels({ state, disabled, apply }: { state: LampState; disabled: boolean; apply: (action: Action) => void }) {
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
  return <>
    <div className="power-actions" role="group" aria-label="מצבי תאורה">
      {([['on', 'הדלקת הכול'], ['off', 'כיבוי הכול'], ['main', 'ראשית בלבד'], ['ambient', 'הילה בלבד']] as const).map(([key, text]) =>
        <button key={key} disabled={disabled} className={key === 'on' ? 'primary' : undefined}
          onClick={() => write(actions[key]!)}>{text}</button>)}
    </div>
    <div className="channels">
      <article className="panel channel">
        <div className="section-head"><h2>תאורה ראשית</h2><button disabled={disabled || state.main_power === undefined} aria-pressed={state.main_power ?? false}
          onClick={() => write({ main_power: !state.main_power })}>{state.main_power ? 'כיבוי' : 'הדלקה'}</button></div>
        <Slider label="עוצמה ראשית" min={1} max={100} value={state.main_brightness} suffix="%" disabled={disabled || !state.main_power} apply={main_brightness => write({ main_brightness })} />
        <Slider label="גוון לבן ראשי" min={2700} max={6500} value={state.main_kelvin} suffix="K" disabled={disabled || !state.main_power || Boolean(state.main_night)}
          apply={main_kelvin => write({ main_kelvin })} />
        <div className="segmented">{[false, true].map(night =>
          <button key={String(night)} disabled={disabled || !state.main_power} aria-pressed={night === state.main_night}
            onClick={() => write({ main_night: night })}>{night ? 'תאורת לילה' : 'תאורת יום'}</button>)}</div>
      </article>
      <article className="panel channel">
        <div className="section-head"><h2>הילה אחורית</h2><button disabled={disabled || state.ambient_power === undefined} aria-pressed={state.ambient_power ?? false}
          onClick={() => write({ ambient_power: !state.ambient_power })}>{state.ambient_power ? 'כיבוי' : 'הדלקה'}</button></div>
        <Slider label="עוצמת הילה" min={1} max={100} value={state.ambient_brightness} suffix="%" disabled={disabled || !state.ambient_power}
          apply={ambient_brightness => write({ ambient_brightness })} />
        <form className="color-row" onSubmit={e => { e.preventDefault(); write({ ambient_rgb: colorNumber(draft ?? color) }); setDraft(undefined); }}>
          <label>צבע ההילה<input ref={colorPicker} type="color" value={draft && /^#[0-9a-f]{6}$/i.test(draft) ? draft : color} disabled={disabled || !state.ambient_power}
            onChange={e => setDraft(e.target.value)} /></label>
          <label>צבע HEX<input value={draft ?? color} dir="ltr" maxLength={7} required pattern="#[0-9a-fA-F]{6}" disabled={disabled || !state.ambient_power} onChange={e => setDraft(e.target.value)} /></label>
          <button disabled={disabled || !state.ambient_power}>החל צבע</button>
        </form>
        <Slider label="רוויה" min={0} max={100} value={state.ambient_saturation} suffix="%" disabled={disabled || !state.ambient_power}
          apply={ambient_saturation => write({ ambient_saturation, ambient_hue: state.ambient_hue ?? 0 })} />
        <Slider label="גוון לבן של ההילה" min={2700} max={6500} value={state.ambient_kelvin} suffix="K" disabled={disabled || !state.ambient_power}
          apply={ambient_kelvin => write({ ambient_kelvin })} />
      </article>
    </div>
    <label>מעבר ידני <select value={transition} onChange={event => setTransition(Number(event.target.value))}>
      <option value={0}>מיידי</option><option value={500}>חצי שנייה</option><option value={1000}>שנייה</option><option value={2500}>2.5 שניות</option>
    </select></label>
  </>;
}

function NativeTimer({ id, enabled, show }: { id: string; enabled: boolean; show: (message: string) => void }) {
  const [deadline, setDeadline] = useState<number | null>();
  const [now, setNow] = useState(Date.now);
  const revision = useRef(0);
  const writing = useRef(false);
  const operation = useOperation();
  useEffect(() => {
    if (!enabled) return;
    const stop = new AbortController();
    function refresh() {
      if (writing.current) return;
      const reading = ++revision.current;
      void api('/devices/' + id + '/timer', timer, 'GET', undefined, stop.signal).then(reply => {
        if (!stop.signal.aborted && reading === revision.current) {
          setDeadline(reply.timers[0] ? Date.now() + reply.timers[0].delay * 60_000 : null);
        }
      }).catch(() => { if (!stop.signal.aborted && reading === revision.current) setDeadline(undefined); });
    }
    refresh();
    const poll = setInterval(refresh, 60_000);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => { stop.abort(); clearInterval(poll); clearInterval(tick); };
  }, [id, enabled]);
  function readOrSet(minutes?: number | null) {
    void operation.perform(async () => {
      ++revision.current;
      writing.current = true;
      try {
        const reply = await api('/devices/' + id + '/timer', timer, minutes === undefined ? 'GET' : 'POST',
          minutes === undefined ? undefined : { minutes });
        setDeadline(reply.timers[0] ? Date.now() + reply.timers[0].delay * 60_000 : null);
        show(reply.verified ? 'מצב הטיימר נקרא מההתקן' : 'הטיימר המבוקש טרם אומת');
      } finally { writing.current = false; }
    });
  }
  const remaining = deadline ? Math.ceil((deadline - now) / 60_000) : 0;
  return <>
    <p role="status">{!enabled ? 'הטיימר בהתקן אינו זמין' : deadline === undefined ? 'מצב הטיימר טרם נקרא' :
      deadline === null ? 'אין טיימר כיבוי בהתקן' : remaining > 0 ? 'כ־' + remaining + ' דקות לטיימר בהתקן' : 'מועד הכיבוי המשוער הגיע · נדרשת קריאה'}</p>
    {operation.notice && <p role="status">{operation.notice}</p>}
    <form className="inline" onSubmit={e => { e.preventDefault(); readOrSet(Number(new FormData(e.currentTarget).get('minutes'))); }}>
      <fieldset disabled={!enabled || operation.busy} className="inline"><label>טיימר כיבוי פנימי בדקות <input type="number" name="minutes" min="1" max="60" defaultValue="30" required /></label>
        <button>הפעל טיימר</button><button type="button" onClick={() => readOrSet()}>בדיקת טיימר</button>
        <button type="button" onClick={() => readOrSet(null)}>בטל טיימר</button></fieldset>
    </form>
  </>;
}

function App() {
  const feed = useDeviceFeed(connect, overview, 30000);
  const data = feed.value;
  const [tab, setTab] = useState<Tab>('light');
  const [profile, setProfile] = useState<Profile | null>();
  const [schedule, setSchedule] = useState<Schedule | null>();
  const [day, setDay] = useState<number>();
  const operation = useOperation();
  const { theme, setTheme } = useTheme('homehub.theme');
  const preview = useRef<LivePreview | undefined>(undefined);
  const current = feed.freshness === 'current';
  const readonly = Boolean(mount);
  const editDisabled = !current || operation.busy || readonly;
  const liveDisabled = !current || !data?.online || !data.device || operation.busy || data.pending;
  const state = data?.state ?? {};
  const latest = new Map<string, string>();
  for (const entry of data?.history ?? []) if (entry.schedule && !latest.has(entry.schedule)) latest.set(entry.schedule, entry.status);
  const pending = Array.from(latest.values()).filter(value => statesRequiringReview.has(value)).length;
  const describe = (reply: { status: string; unverified_fields?: string[] }) =>
    (status[reply.status] ?? reply.status) + (reply.unverified_fields?.length
      ? ' · לא אומתו ' + reply.unverified_fields.map(key => fieldNames[key] ?? key).join(', ') : '');
  const restored = (reply: Result) => reply.status === 'verified' ? 'מצב התאורה הקודם שוחזר' : describe(reply);
  function endPreview(demo: LivePreview | undefined) {
    if (!demo) return;
    demo.closed = true;
    if (!demo.token) return;
    return demo.restoring ??= api('/preview/' + encodeURIComponent(demo.token), result, 'DELETE').then(reply => {
      delete demo.token;
      return reply;
    }).catch(error => {
      delete demo.restoring;
      throw error;
    });
  }
  function closeProfile() {
    setProfile(undefined);
    const demo = preview.current;
    void endPreview(demo)?.then(reply => {
      if (preview.current === demo) operation.setNotice(restored(reply));
    }).catch(error => {
      if (preview.current === demo) operation.setNotice(error instanceof Error ? error.message : 'שחזור התאורה לא אומת');
    });
  }
  function changeTab(next: Tab) {
    if (tab === 'profiles' && next !== 'profiles') closeProfile();
    setTab(next);
  }
  function startPreview(action: Action) {
    void operation.perform(async () => {
      const previous = preview.current;
      const demo: LivePreview = { closed: false };
      preview.current = demo;
      try { await endPreview(previous); }
      catch (error) { preview.current = previous; throw error; }
      if (demo.closed) return '';

      const reply = await api('/preview', result, 'POST', action);
      if (reply.token) demo.token = reply.token;
      if (demo.closed) {
        const canceled = await endPreview(demo);
        return canceled ? restored(canceled) : '';
      }
      return reply.token ? 'התצוגה החיה פעילה לדקה' : describe(reply);
    }, message => message);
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
    if (await mutate('/schedules' + (schedule?.id ? '/' + schedule.id : ''), schedule?.id ? 'PATCH' : 'POST', body, 'התזמון נשמר')) {
      setSchedule(undefined);
    }
  }
  const applyProfile = (id: string) => void operation.perform(() => api('/profiles/' + id + '/apply', result, 'POST'), describe);
  return <>
    <AppHeader title="תאורה" home={mount ? '/' : '/home'} theme={theme} toggleTheme={() => setTheme(theme === 'light' ? 'dark' : 'light')}>
      <nav className="app-header-tabs" aria-label="מסכי תאורה">{Object.entries(tabs).map(([id, label]) =>
        <button type="button" key={id} aria-pressed={tab === id} onClick={() => changeTab(id as Tab)}>{label}</button>)}
      </nav>
    </AppHeader>
    <main>
      <div className="lamp-summary"><div className="lamp-identity">
        <figure id="fixture" aria-label="המחשה של התאורה" style={appearance(state)}><div className="aura" /><div className="shade" /><div className="lens" /></figure>
        <div className="lamp-heading">{data?.name && data.name !== 'המנורה שלי' && <h2 dir="auto">{data.name}</h2>}
          <p id="active-profile">{data?.profiles.find(item => item.id === data.active_profile)?.name}</p>
          <p className="connection" data-online={current && data?.online === true} role="status">{current ? data?.online ? 'המנורה מחוברת' : 'המנורה לא זמינה' : freshnessLabel(feed)}</p>
        </div>
      </div>
      <div className="favorites">{data?.profiles.filter(item => item.favorite).map(item =>
        <button key={item.id} className="profile-button" disabled={liveDisabled} aria-pressed={data?.active_profile === item.id} onClick={() => applyProfile(item.id)}>
          <span aria-hidden="true">{icon[item.icon]}</span><bdi>{item.name}</bdi></button>)}</div>
      </div>
      {operation.notice && <output role="status" id="notice">{operation.notice}</output>}
      {data?.health.components.scheduler?.state && data.health.components.scheduler.state !== 'running' &&
        <p className="service-alert" role="alert">מנוע התזמונים אינו פעיל כרגע.</p>}
      {pending > 0 && <button className="service-alert" onClick={() => changeTab('schedules')}>{pending} ביצועי תזמון דורשים בדיקה</button>}
      {tab === 'light' && <>
        <Channels state={state} disabled={liveDisabled} apply={action => data?.device && void operation.perform(
          () => api('/devices/' + data.device!.id + '/state', result, 'PATCH', action), describe)} />
        <p>{data?.schedules.find(item => item.enabled && item.next)?.next
          ? 'התזמון הבא · ' + clock.format(data.schedules.find(item => item.enabled && item.next)!.next! * 1000) : ''}</p>
      </>}
      {tab === 'profiles' && <section className="screen">
        <article className="panel"><div className="section-head"><h2>פרופילים</h2>
          <button className="primary" disabled={editDisabled} onClick={() => setProfile(null)}>פרופיל חדש</button></div>
          <form className="inline" onSubmit={async event => {
            event.preventDefault();
            const form = event.currentTarget;
            if (await mutate('/profiles/capture', 'POST', { name: new FormData(form).get('name') }, 'מצב התאורה נשמר')) form.reset();
          }}><label>שמירת המצב הנוכחי<input name="name" placeholder="שם הפרופיל" required maxLength={80} /></label>
            <button disabled={liveDisabled || readonly}>שמור מצב</button></form>
          {!data?.profiles.length && <p>אין פרופילים שמורים.</p>}
          <div className="rows">{data?.profiles.map(item => <div className="row" key={item.id}>
            <button className="profile-button" disabled={liveDisabled} onClick={() => applyProfile(item.id)}>{icon[item.icon]} <bdi>{item.name}</bdi></button>
            <div className="row-actions">
              <button disabled={editDisabled} onClick={() => setProfile(item)}>ערוך</button>
              <button disabled={editDisabled} onClick={() => setProfile({ ...item, id: '', name: item.name.slice(0, 69) + ' · עותק' })}>שכפל</button>
              <button disabled={editDisabled} onClick={() => void mutate('/profiles/' + item.id, 'PATCH',
                { name: item.name, icon: item.icon, action: item.action, favorite: !item.favorite }, 'הפרופיל עודכן')}>
                {item.favorite ? 'הסר ממועדפים' : 'הוסף למועדפים'}</button>
              <button disabled={editDisabled} onClick={() => { if (confirm('למחוק את הפרופיל ״' + item.name + '״?')) void mutate('/profiles/' + item.id, 'DELETE', undefined, 'הפרופיל נמחק'); }}>מחק</button>
            </div>
          </div>)}</div>
        </article>
        {profile !== undefined && <ProfileEditor key={profile?.id ?? 'new'} existing={profile ?? undefined} state={state}
          busy={editDisabled} canPreview={!liveDisabled && !readonly} close={closeProfile} save={saveProfile}
          preview={startPreview} />}
      </section>}
      {tab === 'schedules' && <section className="screen">
        <article className="panel"><div className="section-head"><div><h2>תזמונים</h2><p>שעון ישראל · דורש שרת HomeHub פעיל.</p></div>
          <button className="primary" disabled={editDisabled} onClick={() => setSchedule(null)}>תזמון חדש</button></div>
          <div className="schedule-week">{[6, 0, 1, 2, 3, 4, 5].map(index => <button key={index} aria-pressed={day === index}
            onClick={() => setDay(day === index ? undefined : index)}>{weekdays[index]} · {data?.schedules.filter(item =>
              item.kind !== 'once' && item.enabled && item.days.includes(index)).length ?? 0}</button>)}</div>
          <div className="rows">{data?.schedules.filter(item => day === undefined || (item.kind !== 'once' && item.days.includes(day))).map(item =>
            <div className="row" key={item.id}><div><strong>{item.name}</strong><p>{item.kind !== 'once' && item.days.map(index => weekdays[index]).join(' ') + ' · '}
              {item.enabled ? item.next ? clock.format(item.next * 1000) : 'ללא מועד קרוב' : 'מושהה'}
              {item.profile && ' · ' + (data.profiles.find(p => p.id === item.profile)?.name ?? '')}</p></div>
              <div className="row-actions"><button disabled={editDisabled} onClick={() => setSchedule(item)}>ערוך</button>
                <button disabled={editDisabled} onClick={() => setSchedule({ ...item, id: '', name: item.name.slice(0, 69) + ' · עותק' })}>שכפל</button>
                <button disabled={editDisabled} onClick={() => void mutate('/schedules/' + item.id, 'PATCH',
                  { ...rulePayload(item), enabled: !item.enabled, paused_until: null }, 'התזמון עודכן')}>{item.enabled ? 'השהה' : 'חדש'}</button>
                <button disabled={editDisabled || (!item.next && !item.skipping)} onClick={() => void mutate('/schedules/' + item.id + '/skip', 'POST', undefined, 'התזמון עודכן')}>
                  {item.skipping ? 'בטל דילוג' : 'דלג על הבא'}</button>
                <button disabled={editDisabled} onClick={() => { if (confirm('למחוק את התזמון ״' + item.name + '״?')) void mutate('/schedules/' + item.id, 'DELETE', undefined, 'התזמון נמחק'); }}>מחק</button>
              </div></div>)}</div>
          <details><summary>היסטוריית ביצועים</summary><ul>{data?.history.map(item => <li key={item.id}>{item.name} · {clock.format(item.time * 1000)} · {status[item.status] ?? item.status}</li>)}</ul></details>
        </article>
        {schedule !== undefined && <ScheduleEditor key={schedule?.id ?? 'new'} existing={schedule ?? undefined} profiles={data?.profiles ?? []}
          busy={editDisabled} save={body => void saveSchedule(body)} close={() => setSchedule(undefined)} />}
      </section>}
      {tab === 'settings' && <section className="panel"><h2>הגדרות</h2>
        <p>{data?.device ? [data.device.model, 'קושחה ' + data.device.firmware, data.device.ip].join(' · ') : 'ממתין לזיהוי המנורה'}</p>
        <form className="inline" onSubmit={e => { e.preventDefault(); if (data?.device) void mutate('/devices/' + data.device.id + '/name',
          'PATCH', { name: new FormData(e.currentTarget).get('name') }, 'השם נשמר'); }}>
          <label>שם המנורה<input key={data?.name} name="name" required maxLength={80} defaultValue={data?.name} /></label>
          <button disabled={editDisabled || !data?.device}>שינוי שם</button></form>
        <form className="inline" onSubmit={e => {
          e.preventDefault();
          const address = String(new FormData(e.currentTarget).get('address') ?? '').trim();
          void operation.perform(() => api('/discovery', jsonObject, 'POST', address ? { address } : {}),
            reply => reply.discovered ? 'החיפוש הושלם' : 'לא התקבלה תשובת גילוי. בדקו את LAN Control ואת כתובת המנורה.');
        }}><label>כתובת IP אופציונלית<input name="address" dir="ltr" maxLength={15} inputMode="decimal" /></label>
          <button disabled={editDisabled}>גילוי מנורה</button></form>
        <div className="split-buttons">
          <button onClick={() => downloadJson('lighting-diagnostics.json', { ...data, profiles: undefined, schedules: undefined, history: undefined })}>דוח אבחון</button>
          <button disabled={readonly} onClick={() => void operation.perform(async () => downloadJson('lighting-backup.json', await api('/backup', jsonObject)))}>ייצוא גיבוי</button>
          <label>ייבוא גיבוי <input type="file" accept=".json,application/json" disabled={editDisabled} onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file || !confirm('להחליף פרופילים ותזמונים מקומיים בנתוני הגיבוי?')) return;
            void operation.perform(async () => {
              if (file.size > 256 * 1024) throw new Error('קובץ הגיבוי גדול מדי');
              await api('/backup', jsonObject, 'POST', JSON.parse(await file.text()));
            }, 'הגיבוי שוחזר');
          }} /></label>
        </div>
        <details><summary>טיימר בהתקן וברירת מחדל</summary>
          {data?.device && <NativeTimer key={data.device.id} id={data.device.id} enabled={!liveDisabled && data.device.commands.includes('cron_get')}
            show={operation.setNotice} />}
          <button disabled={liveDisabled || readonly || !data?.device?.commands.some(item => item === 'set_default' || item === 'bg_set_default')} onClick={() => {
            if (data?.device && confirm('לשמור בהתקן את מצב הערוצים הדולקים לאחר חזרת החשמל?')) void operation.perform(
              () => api('/devices/' + data.device!.id + '/power-on-default', result, 'POST'), describe);
          }}>שמור מצב כברירת מחדל בהתקן</button>
        </details>
        <details><summary>פרופילים ותזמונים מהאפליקציה המקורית</summary><p>אפשר להפעיל פרופיל באפליקציה המקורית ולשמור את המצב כאן. תזמונים מקוריים מנוהלים באפליקציה שבה נוצרו.</p></details>
      </section>}
    </main>
  </>;
}

createRoot(document.getElementById('app')!).render(<App />);
