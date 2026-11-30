import { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { array, bool, decode, deviceClient, num, object, optionalOutcome, str } from '../../../shared/ui/react/device-client.ts';
import type { CommandOutcome } from '../../../shared/ui/react/device-client.ts';
import { DeviceDialog, freshnessLabel, ThemeButton, useOperation, useTheme } from '../../../shared/ui/react/device-ui.tsx';
import { usePolling } from '../../../shared/ui/react/usePolling.ts';
import { XiaomiWizard } from './xiaomi-wizard.tsx';
import './style.css';

const availability = { waiting: 'ממתין לקריאה', online: 'מחובר', offline: 'המטהר אינו זמין', needsAuthorization: 'נדרש חיבור מחדש',
  identityMismatch: 'נמצא מכשיר אחר בכתובת', unverified: 'תוצאת הפקודה לא אומתה', pendingVerification: 'ממתין לאימות מקומי' };
const messages: Record<string, string> = { invalidInput: 'בדקו את הכתובת, האסימון ושם המטהר.', sessionExpired: 'רעננו את הדף ונסו שוב.',
  authorizationUnverified: 'המטהר לא החזיר תשובה מאומתת. בדקו את החיבור ואת האסימון של המטהר הזה.',
  alreadyRegistered: 'המטהר נמצא כבר ב־AirCare. אפשר לעדכן את החיבור מכרטיס המכשיר.', notFound: 'המטהר לא נמצא.',
  identityMismatch: 'המכשיר בכתובת הזו אינו המטהר שנבחר.', addressInUse: 'הכתובת משויכת למטהר אחר.',
  unsupportedModel: 'הדגם המדווח אינו מופיע ברשימת הדגמים שנבדקים כעת.',
  vaultUnavailable: 'לא ניתן לשמור את ההרשאה המוצפנת ב־Windows.', busy: 'פעולה אחרת עדיין מתבצעת.', deviceLimit: 'רשימת המטהרים מלאה.' };
const modeNames = ['אוטומטי', 'שינה', 'מועדף', 'ידני'];
const api = deviceClient('/api', { 'X-AirCare-Client': 'web' }, { error: code => messages[code] ?? 'הפעולה לא הושלמה.',
  renew: async () => { await fetch('/', { cache: 'no-store', signal: AbortSignal.timeout(4000) }); } });
type Device = { id: string; name: string; room: string; model: string; ip: string; availability: keyof typeof availability;
  checkedAt: number | null; values: Record<string, number | boolean>; controls: string[] };
type Sample = { time: number; pm25: number };
const isDevice = (item: unknown): item is Device => object(item) && [item.id, item.name, item.room, item.model, item.ip].every(str) &&
  typeof item.id === 'string' && /^[a-f0-9]{8}$/.test(item.id) && str(item.availability) && Object.hasOwn(availability, item.availability) &&
  (item.checkedAt === null || num(item.checkedAt)) && object(item.values) && Object.values(item.values).every(v => num(v) || bool(v)) && array(item.controls, str);
const overview = (value: unknown) => decode<{ devices: Device[] }>(value, object(value) && array(value.devices, isDevice));
const single = (value: unknown) => decode<Device>(value, isDevice(value));
const outcome = (value: unknown) => decode<{ outcome: CommandOutcome }>(value,
  object(value) && value.outcome !== undefined && optionalOutcome(value.outcome));
const reading = (value: unknown): value is Sample => object(value) && num(value.time) && num(value.pm25) && value.pm25 >= 0;
const history = (value: unknown) => decode<{ samples: Sample[] }>(value, object(value) && array(value.samples, reading));
const none = () => undefined;
const time = new Intl.DateTimeFormat('he-IL', { hour: '2-digit', minute: '2-digit' });

function Graph({ samples }: { samples: Sample[] }) {
  if (samples.length < 2) return <p className="empty-chart">הגרף יתעדכן לאחר שיצטברו מדידות.</p>;
  const first = samples[0]!;
  const last = samples.at(-1)!;
  const span = Math.max(1, last.time - first.time);
  const peak = Math.max(40, ...samples.map(point => point.pm25));
  const paths: string[][] = [[]];
  let previous = first.time;
  for (const point of samples) {
    if (point.time - previous > 150) paths.push([]);
    paths.at(-1)!.push(`${10 + 300 * (point.time - first.time) / span},${90 - 77 * point.pm25 / peak}`);
    previous = point.time;
  }
  return <><svg className="chart" viewBox="0 0 320 100" role="img" aria-label="היסטוריית ריכוז חלקיקי PM2.5">
    <path className="chart-grid" d="M10 20h300M10 45h300M10 70h300M10 90h300"/>
    {paths.map((points, i) => points.length > 1 ? <polyline key={i} points={points.join(' ')}/> :
      <circle key={i} cx={points[0]?.split(',')[0]} cy={points[0]?.split(',')[1]} r="2"/>)}
  </svg><div className="chart-times" dir="ltr"><span>{time.format(first.time * 1000)}</span><span>{time.format(last.time * 1000)}</span></div></>;
}

function History({ id }: { id: string }) {
  const read = useCallback((signal: AbortSignal) => api('/devices/' + id + '/history', history, 'GET', undefined, signal), [id]);
  const graph = usePolling(read, 30000);
  return <section className="panel history"><div className="section-head"><h2>איכות האוויר היום</h2>
    <span className="muted">{graph.freshness === 'stale' ? 'מידע ישן' : '24 שעות אחרונות'}</span></div>
    {graph.value ? <Graph samples={graph.value.samples} /> : <p className="empty-chart">{freshnessLabel(graph)}</p>}
  </section>;
}

function Enrollment({ existing, close, saved }: { existing?: Device; close: () => void; saved: (id: string) => void }) {
  const operation = useOperation();
  return <DeviceDialog title={existing ? 'עדכון חיבור המטהר' : 'הוספת מטהר אוויר'} close={() => { if (!operation.busy) close(); }}>
    <p className="muted">השתמשו בכתובת שהנתב מציג ובאסימון של המטהר מחשבון Xiaomi Home.</p>
    <form onSubmit={event => {
      event.preventDefault();
      const form = event.currentTarget;
      const fields = new FormData(form);
      const body = Object.fromEntries(fields);
      const secret = form.elements.namedItem('token');
      if (secret instanceof HTMLInputElement) secret.value = '';
      void operation.perform(async () => {
        const device = await api('/devices' + (existing ? '/' + existing.id : ''), single, existing ? 'PATCH' : 'POST', body);
        saved(device.id);
      });
    }}>
      <label>שם המטהר<input name="name" required maxLength={64} defaultValue={existing?.name} autoFocus /></label>
      <label>חדר<input name="room" maxLength={64} defaultValue={existing?.room}/></label>
      <label>כתובת IPv4<input name="ip" required dir="ltr" inputMode="decimal" maxLength={15} defaultValue={existing?.ip} placeholder="192.168.1.25" /></label>
      <label>אסימון miIO<input name="token" type="password" required autoComplete="off" dir="ltr" minLength={32} maxLength={32} pattern="[A-Fa-f0-9]{32}" /></label>
      {operation.notice && <p role="alert">{operation.notice}</p>}
      <button className="primary" disabled={operation.busy}>{operation.busy ? 'בודק את החיבור…' : 'אימות ושמירה'}</button>
    </form>
  </DeviceDialog>;
}

function App() {
  const { theme, setTheme } = useTheme('aircare-theme');
  const [epoch, setEpoch] = useState(0);
  const reload = () => setEpoch(value => value + 1);
  const [selection, select] = useState('');
  const [showXiaomi, setShowXiaomi] = useState(false);
  const [enroll, setEnroll] = useState<Device | 'new'>();
  const [settings, setSettings] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const operation = useOperation();
  const load = useCallback((signal: AbortSignal) => api('/devices', overview, 'GET', undefined, signal), [epoch]);
  const stream = usePolling(load, 2500);
  const devices = stream.value?.devices ?? [];
  const device = devices.find(item => item.id === selection) ?? devices[0];
  const id = device?.id;
  useEffect(() => { setSettings(false); setConfirm(false); }, [id]);
  const controllable = (field: string) => stream.freshness === 'current' && device?.availability === 'online' && device.controls.includes(field);
  const values = device?.values ?? {};
  const pm25 = values.pm25;
  const filter = values.filterRemaining;
  const online = stream.freshness === 'current' && device?.availability === 'online';
  const result = (reply: { outcome: CommandOutcome }) => ({ verified: 'מצב המטהר אומת.', uncertain: 'התוצאה לא אומתה. קראו שוב את מצב המטהר.',
    rejected: reply.outcome.code === 'busy' ? 'המטהר עסוק בקריאה. נסו שוב בעוד רגע.' : 'הפקודה לא נשלחה. בדקו את הזמינות ואת היכולת.',
    sent: 'הפקודה נשלחה.', acknowledged: 'הפקודה אושרה וממתינה לאימות.', accepted: 'הפקודה התקבלה.', partial: 'הפעולה אומתה חלקית.' })[reply.outcome.state];
  function command(field: string, value: number | boolean) {
    if (!id || !controllable(field)) return;
    void operation.perform(async () => {
      const reply = await api('/devices/' + id + '/command', outcome, 'POST', { field, value });
      reload();
      return reply;
    }, result);
  }
  const measure = (key: string, unit: string) => typeof values[key] === 'number' ? `${values[key]}${unit}` : '—';
  const selectors = [{ key: 'manualLevel', title: 'דרגה ידנית', options: [1, 2, 3] }, { key: 'fanLevel', title: 'דרגת מאוורר', options: [1, 2, 3] },
    { key: 'favoriteLevel', title: 'דרגה מועדפת', options: Array.from({ length: 12 }, (_, j) => j) },
    { key: 'brightness', title: 'בהירות תצוגה', options: [0, 1, 2], names: ['כבויה', 'עמומה', 'מלאה'] },
    { key: 'temperatureUnit', title: 'יחידות תצוגה', options: [1, 2], names: ['צלזיוס', 'פרנהייט'] }];
  return <main>
    <header className="top"><div><a className="home" href="/home">HomeHub</a><h1>AirCare <span>מטהרי אוויר</span></h1></div>
      <ThemeButton theme={theme} toggle={() => setTheme(theme === 'light' ? 'dark' : 'light')} /></header>
    <div className="toolbar"><span className="muted">{stream.freshness === 'current' ? `${devices.length} מטהרים` : freshnessLabel(stream)}</span>
      <button className="primary" onClick={() => setShowXiaomi(true)}>＋ הוספת מטהר</button></div>
    <div className="notice" role="status">{operation.notice}</div>
    {!device && <section className="panel empty"><h2>{stream.freshness === 'loading' ? 'טוען את רשימת המטהרים…' : 'אין מטהרים ברשימה'}</h2>
      <p>יש לחבר מטהר שכבר מופיע באפליקציית Xiaomi Home.</p><button onClick={() => setShowXiaomi(true)}>חיבור מטהר</button></section>}
    {device && <>
      {devices.length > 1 && <label className="picker">מטהר נבחר<select value={id} onChange={e => { select(e.target.value); operation.setNotice(''); }}>
        {devices.map(item => <option key={item.id} value={item.id}>{item.name}{item.room ? ' · ' + item.room : ''}</option>)}
      </select></label>}
      <div className="dashboard">
        <section className="panel air"><div className="section-head"><div><h2>{device.name}</h2>
          <span className="muted">{device.room || 'Xiaomi Smart Air Purifier 4'}</span></div>
          <span className={'badge' + (online ? ' online' : '')}>{stream.freshness === 'current' ? availability[device.availability] : 'מידע ישן'}</span></div>
          <div className="gauge">
            <svg viewBox="0 0 260 160" aria-hidden="true"><path className="track" d="M32 140a104 104 0 1 1 196 0" pathLength="100" />
              {num(pm25) && <path className="fill" d="M32 140a104 104 0 1 1 196 0" pathLength="100" strokeDasharray={`${Math.max(2, Math.min(100, pm25))} 100`} />}</svg>
            <div className="gauge-value"><strong>{num(pm25) ? pm25 : '—'}</strong><span dir="ltr">PM2.5 · µg/m³</span></div>
          </div>
          <p className="freshness">{device.checkedAt !== null ? `${online ? 'נמדד' : 'מדידה אחרונה'} ב־${time.format(device.checkedAt * 1000)}` : 'אין עדיין מדידה'}</p>
          <div className="metrics"><div><b dir="ltr">{measure('temperature', '°C')}</b><span>טמפרטורה</span></div>
            <div><b dir="ltr">{measure('humidity', '%')}</b><span>לחות</span></div><div><b dir="ltr">{measure('motorRpm', '')}</b><span>סל״ד</span></div></div>
        </section>
        <div className="controls">
          <section className="panel"><div className="section-head"><h2>מצב פעולה</h2>
            {bool(values.power) && <button type="button" disabled={operation.busy || !controllable('power')} onClick={() => command('power', !values.power)}>
              {values.power ? 'כיבוי' : 'הפעלה'}</button>}</div>
            {num(values.mode) && <div className="modes">{modeNames.map((name, index) => <button key={name} type="button" aria-pressed={values.mode === index}
              disabled={operation.busy || !controllable('mode')} onClick={() => command('mode', index)}>{name}</button>)}</div>}
          </section>
          <section className="panel"><div className="section-head"><div><h2>מצב המסנן</h2><p className="muted">{num(values.filterDays) ? `${values.filterDays} ימים מדווחים` : 'זמן נותר לפי המטהר'}</p></div>
            <span className="filter" dir="ltr">{num(filter) ? `${filter}%` : '—'}</span></div></section>
          <section className="panel actions"><button disabled={operation.busy || stream.freshness !== 'current'} onClick={() => void operation.perform(async () => {
            const item = await api('/devices/' + id + '/refresh', single, 'POST'); reload(); return item;
          }, item => availability[item.availability])}>רענון מצב</button>
            <button onClick={() => setSettings(true)}>הגדרות המטהר</button></section>
        </div>
        <History id={device.id} key={device.id} />
      </div>
    </>}
    {settings && device && <DeviceDialog title="הגדרות המטהר" close={() => setSettings(false)}>
      <p dir="ltr" className="model">{device.model} · {device.ip}</p>
      <div className="settings-grid">{selectors.filter(item => num(values[item.key])).map(item => <label key={item.key}>{item.title}
        <select value={String(values[item.key])} disabled={!controllable(item.key) || operation.busy} onChange={e => command(item.key, Number(e.target.value))}>
          {item.options.map((value, index) => <option key={value} value={value}>{item.names?.[index] ?? value}</option>)}
        </select></label>)}
        {num(values.favoriteSpeed) && <form onSubmit={event => { event.preventDefault();
          command('favoriteSpeed', Number(new FormData(event.currentTarget).get('speed'))); }}><label>סל״ד מועדף
          <input name="speed" type="number" min={200} max={2300} defaultValue={values.favoriteSpeed} required /></label>
          <button disabled={!controllable('favoriteSpeed') || operation.busy}>שמירה</button></form>}
        {([{ key: 'sound', name: 'צלילים' }, { key: 'childLock', name: 'נעילת ילדים' }, { key: 'anion', name: 'יונים שליליים' }])
          .filter(item => bool(values[item.key])).map(item => <button key={item.key} aria-pressed={Boolean(values[item.key])}
            disabled={!controllable(item.key) || operation.busy} onClick={() => command(item.key, !values[item.key])}>{item.name}</button>)}</div>
      {operation.notice && <p role="status">{operation.notice}</p>}
      <div className="actions"><button onClick={() => { setSettings(false); setShowXiaomi(true); }}>עדכון חיבור מחשבון Xiaomi</button>
        <button onClick={() => { setSettings(false); setEnroll(device); }}>עדכון כתובת או אסימון ידנית</button>
        {confirm ? <button onClick={() => void operation.perform(async () => { await api('/devices/' + id, none, 'DELETE'); setSettings(false); reload(); })}>אישור הסרה מ־HomeHub</button> :
          <button onClick={() => setConfirm(true)}>הסרת מטהר</button>}</div>
    </DeviceDialog>}
    {showXiaomi && <XiaomiWizard close={() => setShowXiaomi(false)} manual={() => { setShowXiaomi(false); setEnroll('new'); }}
      imported={deviceId => { if (deviceId) select(deviceId); reload(); }} />}
    {enroll && <Enrollment existing={enroll === 'new' ? undefined : enroll} close={() => setEnroll(undefined)} saved={id => {
      select(id); setEnroll(undefined); operation.setNotice('המטהר נוסף לאחר קריאה מאומתת.'); reload();
    }} />}
    <footer>שליטה מקומית · הנתונים נקראים מהמטהר</footer>
  </main>;
}

const root = document.getElementById('app');
if (root) createRoot(root).render(<App />);
