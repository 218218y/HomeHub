import { useCallback, useEffect, useRef, useState } from 'react';
import { usePolling } from '../../shared/ui/react/usePolling.ts';
import { clientHeader, commandPlan, commandVerified, cookieNames, decodeCard, readPath, validTarget, type Action, type Range, type Target } from './native-shortcut-contract.mts';

async function request(target: Target, gateway: boolean, signal: AbortSignal, action?: Action) {
  const local = `/api/v1/shortcuts/${target.app}/${target.id}`;
  const base = `/apps/${target.app}`;
  const plan = action ? commandPlan(target, action) : { path: readPath(target), method: 'GET', body: undefined };
  const send = () => fetch(gateway ? base + plan.path : local, {
    method: gateway ? plan.method : action ? 'POST' : 'GET',
    headers: { [gateway ? clientHeader(target.app) : 'x-homehub-client']: gateway ? 'web' : 'shortcut', ...(action && { 'Content-Type': 'application/json' }) },
    body: action ? JSON.stringify(gateway ? plan.body : action) : undefined,
    cache: 'no-store', redirect: 'error', signal,
  });
  let reply = await send();
  // Only reads may be retried. A service restart invalidates its scoped cookie.
  if (!action && gateway && reply.status === 401 && cookieNames[target.app]) {
    await reply.body?.cancel();
    const page = await fetch(base + '/', { cache: 'no-store', redirect: 'error', signal });
    await page.body?.cancel();
    if (!page.ok) throw new Error('Session unavailable');
    signal.throwIfAborted();
    reply = await send();
  }
  if (!reply.ok) { await reply.body?.cancel(); throw new Error('Service unavailable'); }
  const value: unknown = await reply.json();
  signal.throwIfAborted();
  return value;
}

function Brightness({ range, disabled, apply }: { range: Range; disabled: boolean; apply: (action: Action) => void }) {
  const [draft, setDraft] = useState<number>();
  const value = draft ?? range.value;
  return <div className="native-shortcut-range"><label>{range.label} <b dir="ltr">{value}%</b>
    <input type="range" min={range.min} max={range.max} step={1} value={value} disabled={disabled} onChange={event => setDraft(Number(event.target.value))}/></label>
    <button type="button" disabled={disabled || draft === undefined || value === range.value} onClick={() => { setDraft(undefined); apply({ field: range.field, value }); }}>החל</button></div>;
}

export function NativeShortcut({ target, gateway, control }: { target: Target; gateway: boolean; control: boolean }) {
  const { app, id } = target;
  const [revision, refresh] = useState(0);
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const gate = useRef(false);
  const read = useCallback(async (signal: AbortSignal) => {
    if (!visible) throw new Error('Page hidden');
    return decodeCard({ app, id }, await request({ app, id }, gateway, signal));
  }, [app, id, gateway, revision, visible]);
  const state = usePolling(read, 4000, 9000, app + '/' + id);
  const card = state.value;
  const allowed = visible && control && !busy && state.freshness === 'current' && card?.online === true && !card.busy;
  async function run(action: Action) {
    if (!card || !allowed || gate.current || document.hidden) return;
    // A displayed command must still belong to the exact current observation.
    if (!card.controls.some(item => item.field === action.field && item.value === action.value) &&
        !card.ranges?.some(item => item.field === action.field && typeof action.value === 'number' && Number.isInteger(action.value) && action.value >= item.min && action.value <= item.max)) return;
    gate.current = true;
    setBusy(true);
    setNotice('');
    try {
      const verified = commandVerified(await request({ app, id }, gateway, AbortSignal.timeout(45000), action));
      setNotice(verified ? 'הפעולה אומתה מול המכשיר.' : 'הפעולה טרם אומתה. ממתין למצב עדכני.');
    } catch { setNotice('תוצאת הפעולה אינה ידועה. בדקו את מצב המכשיר לפני ניסיון נוסף.'); }
    finally {
      // Invalidate the old observation even on a lost response. No optimistic
      // toggle and no automatic resend of a mutation.
      refresh(value => value + 1);
      setBusy(false);
      gate.current = false;
    }
  }
  if (!validTarget(app, id)) return <p className="home-shortcut-unavailable" role="status">מזהה הקיצור אינו תקין.</p>;
  if (!card) return <p className="home-shortcut-unavailable" role="status">{state.freshness === 'loading' ? 'טוען…' : 'המכשיר אינו זמין'}</p>;
  const online = state.freshness === 'current' && card.online;
  return <section className="native-shortcut" aria-label={card.name}>
    <div className="native-shortcut-heading"><h3 dir="auto">{card.name}</h3><span role="status" data-online={online}>{busy || card.busy ? 'מבצע…' : state.freshness === 'refreshing' ? 'מרענן…' : online ? 'מחובר' : 'לא זמין / מידע ישן'}</span></div>
    {card.details.length > 0 && <div className="native-shortcut-details">{card.details.map((detail, i) => <span key={i} dir="auto">{detail}</span>)}</div>}
    {control && <div className="native-shortcut-actions">{card.controls.map(item => <button key={item.field + ':' + item.value} type="button" disabled={!allowed} aria-pressed={item.selected} onClick={() => void run({ field: item.field, value: item.value })}>{item.label}</button>)}</div>}
    {control && card.ranges?.map(range => <Brightness key={range.field + ':' + revision} range={range} disabled={!allowed} apply={action => void run(action)}/>)}
    {!control && <p className="native-shortcut-notice">הרשאת צפייה בלבד</p>}
    {notice && <p className="native-shortcut-notice" role="status">{notice}</p>}
  </section>;
}
