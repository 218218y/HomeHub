import { useCallback, useEffect, useRef, useState } from 'react';
import { array, bool, decode, deviceClient, num, object, str } from '../../../shared/ui/react/device-client.ts';
import { DeviceDialog, useOperation } from '../../../shared/ui/react/device-ui.tsx';
import { usePolling } from '../../../shared/ui/react/usePolling.ts';

const regions = [['de', 'אירופה'], ['cn', 'סין היבשתית'], ['sg', 'סינגפור'], ['us', 'ארצות הברית'], ['ru', 'רוסיה'], ['tw', 'טייוואן'],
  ['in', 'הודו'], ['i2', 'הודו (שרת נוסף)']];
const statuses = { noAddress: 'Xiaomi לא דיווחה כתובת מקומית', offline: 'ממתין לחיבור לרשת', reachable: 'זמין ברשת · ממתין לאימות',
  addressConflict: 'המכשיר בכתובת הזו אינו תואם לחשבון' };
const problems: Record<string, string> = {
  xiaomiAuthorization: 'Xiaomi לא אישרה את החיבור או שההרשאה פגה. התחברו מחדש.',
  xiaomiVerification: 'Xiaomi דורשת אימות נוסף. השלימו אותו בחשבון Xiaomi בטלפון ונסו להתחבר שוב.',
  xiaomiProtocol: 'התקבלה תשובה לא מזוהה מ־Xiaomi. אפשר לנסות שוב או להשתמש בהוספה ידנית.',
  xiaomiUnavailable: 'השירות של Xiaomi אינו זמין כרגע. בדקו את החיבור לאינטרנט ונסו שוב.',
  xiaomiTransport: 'הקשר עם שרת Xiaomi נותק. נסו להתחבר שוב.',
  xiaomiTls: 'Windows לא הצליח לאמת את תעודת האבטחה של שרת Xiaomi. נסו שוב מאוחר יותר.',
  xiaomiNetFree: 'בקשת החיבור נדחתה בחיבור שעובר דרך נטפרי. מסרו לתמיכה את שעת התקלה ואת פרטי הבקשה שמופיעים כאן.',
  xiaomiRequestRejected: 'בקשת החיבור ל־Xiaomi נדחתה עם HTTP 418. פנו לתמיכה עם שלב החיבור ושעת התקלה.',
  xiaomiTimeout: 'החיבור ל־Xiaomi ארך זמן רב מדי. נסו שוב.',
  xiaomiQrExpired: 'תוקף הקוד פג. קבלו קוד חדש כדי להתחבר.',
  xiaomiRateLimit: 'Xiaomi הגבילה את מספר הניסיונות. המתינו מעט לפני ניסיון נוסף.',
  xiaomiInventory: 'לא ניתן לקרוא את רשימת המכשירים מ־Xiaomi. בדקו את האזור ואת הרשאות החשבון.',
  xiaomiSessionExpired: 'זמן הייבוא הסתיים. התחברו מחדש כדי לטעון את הרשימה.',
  xiaomiNoAttempt: 'ההתחברות הזו כבר הסתיימה.',
  xiaomiBusy: 'מבוצעת פעולה מול Xiaomi. נסו שוב בעוד רגע.',
  xiaomiBadSelection: 'רשימת המכשירים השתנתה. רעננו אותה ובחרו שוב.',
};
const outcomes: Record<string, string> = {
  verified: 'חובר ואומת מול המטהר', pending: 'נשמר וממתין לאימות מקומי', retained: 'ההגדרות הקיימות נשמרו. המטהר מנותק כרגע.',
  identityMismatch: 'המטהר ברשת אינו תואם למכשיר בחשבון', authorizationUnverified: 'המטהר ענה, אך ההרשאה המקומית לא אומתה',
  vaultUnavailable: 'שמירת פרטי החיבור נכשלה', addressInUse: 'הכתובת משויכת למטהר אחר', busy: 'המטהר עסוק. אפשר לנסות שוב.',
  deviceLimit: 'רשימת המטהרים מלאה',
};
const progress: Record<string, string> = { starting: 'מבקש קוד התחברות מ־Xiaomi…', loading: 'קורא את רשימת המטהרים ובודק זמינות ברשת…',
  importing: 'מאמת את המטהרים שנבחרו ושומר את החיבורים…' };
const stages: Record<string, string> = { qr: 'טעינת הקוד', approval: 'המתנה לאישור בטלפון', handshake: 'אימות הכניסה', inventory: 'טעינת רשימת המטהרים' };
const api = deviceClient('/api/xiaomi', { 'X-AirCare-Client': 'web' }, { error: code => problems[code] ?? 'הפעולה מול Xiaomi לא הושלמה.',
  renew: async () => { await fetch('/', { cache: 'no-store', signal: AbortSignal.timeout(4000) }); } });

type Candidate = { key: string; model: string; name: string; room: string; shared: boolean; availability: keyof typeof statuses;
  registered: boolean; selectable: boolean };
type Result = { key: string; name: string; code: string; id: string | null };
type Attempt = { id: string; phase: string; error: string | null; errorStage: string | null; errorStatus?: number | null;
  errorTarget?: string | null; restricted: boolean; seconds: number | null;
  devices: Candidate[]; results: Result[] };
const phases = new Set(['starting', 'qr', 'loading', 'ready', 'importing', 'done', 'failed']);
const isCandidate = (x: unknown): x is Candidate => object(x) && str(x.key) && /^[a-f0-9]{24}$/.test(x.key) && str(x.model) && str(x.name) && str(x.room) &&
  bool(x.shared) && bool(x.registered) && bool(x.selectable) && str(x.availability) && Object.hasOwn(statuses, x.availability);
const isResult = (x: unknown): x is Result => object(x) && str(x.key) && str(x.name) && str(x.code) &&
  (x.id === null || str(x.id) && /^[a-f0-9]{8}$/.test(x.id));
const isAttempt = (x: unknown): x is Attempt => object(x) && str(x.id) && /^[a-f0-9]{32}$/.test(x.id) && str(x.phase) && phases.has(x.phase) &&
  (x.error === null || str(x.error)) && (x.errorStage === null || str(x.errorStage)) && bool(x.restricted) &&
  (x.errorStatus == null || num(x.errorStatus)) && (x.errorTarget == null || str(x.errorTarget)) &&
  (x.seconds === null || num(x.seconds)) && array(x.devices, isCandidate) && array(x.results, isResult);
const current = (x: unknown) => decode<{ attempt: Attempt | null }>(x, object(x) && (x.attempt === null || isAttempt(x.attempt)));
const attempt = (x: unknown) => decode<Attempt>(x, isAttempt(x));

function Qr({ id, seconds }: { id: string; seconds: number }) {
  const [image, setImage] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    let url: string | undefined;
    void fetch(`/api/xiaomi/${id}/qr`, { headers: { 'X-AirCare-Client': 'web' }, cache: 'no-store',
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]) }).then(response => {
      if (!response.ok || response.headers.get('content-type') !== 'image/png') throw new Error();
      return response.blob();
    }).then(blob => {
      if (!abort.signal.aborted) { url = URL.createObjectURL(blob); setImage(url); }
    }).catch(() => { if (!abort.signal.aborted) setFailed(true); });
    return () => { abort.abort(); if (url) URL.revokeObjectURL(url); };
  }, [id]);
  return <div className="xiaomi-qr"><h3>סרקו בטלפון שכבר מחובר ל־Xiaomi Home</h3>
    <p>סרקו עם הטלפון שבו המטהר מופיע ב־Xiaomi Home ואשרו את הכניסה. אם Xiaomi מבקשת אימות נוסף, השלימו אותו באתר שלה בטלפון.</p>
    {image ? <img src={image} width="230" height="230" alt="קוד QR להתחברות לחשבון Xiaomi" /> :
      <p role="status">{failed ? 'טעינת הקוד נכשלה. בטלו את ההתחברות כדי לקבל קוד חדש.' : 'טוען קוד…'}</p>}
    <span className="muted">תוקף הקוד · {Math.ceil(seconds / 60)} דקות</span></div>;
}

export function XiaomiWizard({ close, manual, imported }: { close: () => void; manual: () => void; imported: (id?: string) => void }) {
  const [region, setRegion] = useState('de');
  const [selected, select] = useState<string[]>([]);
  const [latest, setLatest] = useState<Attempt | null>();
  const [revision, revise] = useState(0);
  const [interrupted, setInterrupted] = useState(false);
  const observed = useRef<string | null>(null);
  const reload = (next?: Attempt | null) => { setLatest(next); revise(value => value + 1); };
  const operation = useOperation();
  const load = useCallback((signal: AbortSignal) => api('', current, 'GET', undefined, signal), [revision]);
  const poll = usePolling(load, 1000);
  const flow = poll.freshness === 'current' ? poll.value?.attempt : latest;
  const reachable = poll.freshness === 'current' || latest !== undefined;
  const localOffline = poll.freshness === 'stale' || poll.freshness === 'unavailable';
  const perform = (action: () => Promise<void>) => { void operation.perform(action); };

  useEffect(() => {
    if (poll.freshness !== 'current') return;
    const id = poll.value.attempt?.id ?? null;
    if (!id && observed.current) setInterrupted(true);
    if (id) setInterrupted(false);
    observed.current = id;
  }, [poll]);

  async function disconnect() {
    const active = (await api('', current)).attempt;
    observed.current = null;
    if (active) await api(`/${active.id}`, () => undefined, 'DELETE');
    reload(null);
    select([]);
    imported();
  }

  const leave = (action: () => void) => {
    if (!operation.busy) perform(async () => { await disconnect(); action(); });
  };
  return <DeviceDialog title="הוספת מטהרים מחשבון Xiaomi" close={() => leave(close)}>
    {flow === undefined && !reachable && !localOffline && <p role="status">בודק את מצב ההתחברות…</p>}
    {localOffline && <p role="status">הדפדפן ממתין לחיבור מחדש לשירות AirCare במחשב הזה.</p>}
    {!localOffline && interrupted && flow === null && <p role="status">ניסיון ההתחברות הסתיים כשהשירות חזר לפעול. בקשו קוד חדש.</p>}
    {flow === null && !localOffline && <><p>ייבאו מטהרים שכבר משויכים ל־Xiaomi Home. לאחר החיבור, השליטה במטהרים מתבצעת ברשת הביתית.</p>
      <label>אזור החשבון<select value={region} onChange={event => setRegion(event.target.value)} disabled={operation.busy}>
        {regions.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
      </select></label><p className="muted">בחרו את האזור שמוגדר באפליקציית Xiaomi Home.</p>
      <button className="primary" disabled={operation.busy} onClick={() => perform(async () => { reload(await api('', attempt, 'POST', { region })); })}>התחברות לחשבון Xiaomi</button>
    </>}
    {flow?.phase === 'qr' && reachable && !localOffline && <Qr key={flow.id} id={flow.id} seconds={flow.seconds ?? 0} />}
    {flow && progress[flow.phase] && <p className="xiaomi-progress" role="status">{progress[flow.phase]} {flow.phase === 'importing' && `(${flow.results.length})`}</p>}
    {flow?.phase === 'failed' && <div role="alert">{flow.errorStage && stages[flow.errorStage] && <p><strong>{stages[flow.errorStage]}</strong></p>}
      <p>{flow.error ? problems[flow.error] ?? 'ההתחברות נכשלה.' : 'ההתחברות נכשלה.'}</p>
      {flow.errorStatus && flow.errorTarget && <p dir="ltr"><code>HTTP {flow.errorStatus} · {flow.errorTarget}</code></p>}
      {flow.error === 'xiaomiNetFree' && <p><a href="https://netfree.link/quick-support" target="_blank" rel="noreferrer">תמיכת נטפרי</a></p>}</div>}
    {flow && (flow.phase === 'ready' || flow.phase === 'done') && <>
      {flow.restricted && <p className="muted">לחשבון יש גישה מוגבלת לחלק מהמכשירים המשותפים.</p>}
      {flow.devices.length ? <fieldset className="xiaomi-list"><legend>בחירת מטהרים</legend>{flow.devices.map(item => {
        const result = flow.results.find(row => row.key === item.key);
        const status = result ? outcomes[result.code] : !item.selectable && (item.availability === 'reachable' || item.availability === 'offline')
          ? 'אין הרשאה מקומית זמינה בחשבון' : statuses[item.availability];
        return <label key={item.key} className="xiaomi-device">
        <input type="checkbox" checked={selected.includes(item.key)} disabled={operation.busy || !item.selectable || selected.length === 16 && !selected.includes(item.key)}
          onChange={event => { const checked = event.target.checked; select(old => checked ? [...old, item.key] : old.filter(key => key !== item.key)); }} />
        <span><strong>{item.name}</strong>{item.room && <span className="muted"> · {item.room}</span>}
          <small><bdi>{item.model}</bdi>{item.shared && ' · משותף'}{item.registered && ' · נוסף בעבר'}</small>
          <small>{status ?? 'הייבוא לא הושלם'}</small></span>
      </label>;
      })}</fieldset> : <p>לא נמצאו מטהרים נתמכים באזור הזה. אפשר לבחור אזור אחר לאחר ניתוק החשבון.</p>}
      {flow.results.length > 0 && <ul className="xiaomi-results" aria-label="תוצאות הייבוא">{flow.results.map(item => <li key={item.key}>
        <strong>{item.name}</strong> · {outcomes[item.code] ?? 'הייבוא לא הושלם'}
      </li>)}</ul>}
      <div className="actions">
        <button className="primary" disabled={operation.busy || !selected.some(key => flow.devices.some(item => item.key === key && item.selectable))}
          onClick={() => perform(async () => { reload(await api(`/${flow.id}/import`, attempt, 'POST', { keys: selected })); select([]); })}>ייבוא המטהרים שנבחרו</button>
        <button disabled={operation.busy} onClick={() => perform(async () => { select([]); reload(await api(`/${flow.id}/refresh`, attempt, 'POST')); })}>רענון רשימה</button>
        {flow.phase === 'done' && <button disabled={operation.busy} onClick={() => perform(async () => {
          await disconnect(); imported(flow.results.find(result => result.id)?.id ?? undefined); close();
        })}>סיום ומעבר למטהרים</button>}
      </div>
    </>}
    {operation.notice && <p role="alert">{operation.notice}</p>}
    <div className="xiaomi-footer">
      {flow && <button disabled={operation.busy} onClick={() => perform(disconnect)}>{flow.phase === 'failed' ? 'התחברות מחדש' :
        flow.phase === 'qr' || flow.phase === 'starting' ? 'ביטול ההתחברות' : 'ניתוק חשבון Xiaomi'}</button>}
      <button className="advanced" disabled={operation.busy} onClick={() => leave(manual)}>אפשרויות מתקדמות · הוספה ידנית</button>
    </div>
  </DeviceDialog>;
}
