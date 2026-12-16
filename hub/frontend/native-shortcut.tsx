import { useCallback, useEffect, useRef, useState } from 'react';
import { usePolling } from '../../shared/ui/react/usePolling.ts';
import { clientHeader, commandPlan, commandVerified, cookieNames, decodeCard, lightingChannels, readPath, validTarget,
  type Action, type Control, type Range, type Target } from './native-shortcut-contract.mts';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { boundedJson } from '../../shared/ui/react/device-client.ts';
import { ShortcutHeading, ShortcutReading } from './shortcut-presentation.tsx';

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
  const value = await boundedJson(reply, 1024 * 1024);
  if (value === null) throw new Error('Invalid service reply');
  signal.throwIfAborted();
  return value;
}

function Brightness({ range, disabled, apply }: { range: Range; disabled: boolean; apply: (action: Action) => void }) {
  const [draft, setDraft] = useState<number>();
  const value = draft ?? range.value;
  return <div className="native-shortcut-range"><label><b dir="ltr">{value}%</b>
    <input aria-label={range.label} type="range" min={range.min} max={range.max} step={1} value={value} disabled={disabled} onChange={event => setDraft(Number(event.target.value))}/></label>
    <button type="button" disabled={disabled || draft === undefined || value === range.value} onClick={() => { setDraft(undefined); apply({ field: range.field, value }); }}>החל</button></div>;
}

function DeviceAction({ item, allowed, currentValue, shortLabel, apply }: {
  item: Control; allowed: boolean; currentValue: string | number; shortLabel?: string; apply: (action: Action) => void;
}) {
  const power = item.field.endsWith('power');
  const temperature = item.field === 'temperature';
  return <button type="button" disabled={!allowed} aria-pressed={item.selected} aria-label={item.label}
    title={temperature ? item.label : undefined} data-action={item.field}
    data-tone={power ? item.selected ? 'selected' : 'primary' : undefined} onClick={() => apply({ field: item.field, value: item.value })}>
    {power && <Icon name="power" />}
    {temperature ? <span aria-hidden="true">{Number(item.value) > Number(currentValue) ? '+' : '−'}</span> : shortLabel ?? item.label}
  </button>;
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
  const command = (item: Control, shortLabel?: string) =>
    <DeviceAction key={item.field + ':' + item.value} item={item} allowed={allowed} currentValue={card.reading.value} shortLabel={shortLabel} apply={run} />;
  const mainActions = card.controls.filter(item => item.field !== 'mode');
  const modes = card.controls.filter(item => item.field === 'mode');
  return <section className="native-shortcut" data-lit={card.lit} aria-label={card.name}>
    <ShortcutHeading name={card.name} online={online} status={busy || card.busy ? 'מבצע…' : state.freshness === 'refreshing' ? 'מרענן…' : online ? 'מחובר' : 'לא זמין / מידע ישן'} />
    <ShortcutReading art={app} {...card.reading} />
    {card.details.length > 0 && (app !== 'lighting' || !control) &&
      <div className="native-shortcut-details">{card.details.map((detail, i) => <span key={i} dir="auto">{detail}</span>)}</div>}
    {control && app === 'lighting' && lightingChannels.map(([channel, label]) => {
      const power = card.controls.find(item => item.field === channel + '_power');
      if (!power) return null;
      const range = card.ranges?.find(item => item.field === channel + '_brightness');
      return <div className="shortcut-light-channel" key={channel}>
        <div className="native-shortcut-actions" role="group" aria-label={label}><strong>{label}</strong>{command(power, power.selected ? 'כיבוי' : 'הפעלה')}</div>
        {range && <Brightness key={revision} range={range} disabled={!allowed} apply={run} />}
      </div>;
    })}
    {control && app !== 'lighting' && mainActions.length > 0 && <div className="native-shortcut-actions">{mainActions.map(item => command(item))}</div>}
    {control && modes.length > 0 && <div className="native-shortcut-actions shortcut-modes" role="group" aria-label="מצב הפעלה">{modes.map(item => command(item))}</div>}
    {!control && <p className="native-shortcut-notice">הרשאת צפייה בלבד</p>}
    {notice && <p className="native-shortcut-notice" role="status">{notice}</p>}
  </section>;
}
