import { useEffect, useState } from 'react';
import { ThresholdPreview } from './threshold-preview.tsx';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { readJson } from '../../shared/ui/bounded-json.js';
import { catalog, list, record, names, displayTime, type App, type Row } from './schedule-catalog.mts';
import { dreameIdentity } from './dreame-shortcut-contract.mts';
import { validTarget } from './native-shortcut-contract.mts';

async function load(app: App, gateway: boolean, signal: AbortSignal) {
  const base = '/apps/' + app;
  const local = '/api/v1/shortcuts/' + app + '/@schedules';
  const read = async (path: string, suffix = '') => {
    const options: RequestInit = {
      redirect: 'error',
      cache: 'no-store',
      signal,
      headers: gateway
        ? app === 'dreame' || app === 'camera'
          ? {}
          : { ['x-' + app + '-client']: 'web' }
        : { 'x-homehub-client': 'shortcut' },
    };
    const url = gateway ? base + path : local + suffix;
    let reply = await fetch(url, options);
    if (gateway && reply.status === 401 && app !== 'dreame') {
      await reply.body?.cancel();
      const page = await fetch(base + '/', { signal, redirect: 'error', cache: 'no-store' });
      await page.body?.cancel();
      if (!page.ok) throw Error('Session unavailable');
      reply = await fetch(url, options);
    }
    if (!reply.ok) {
      await reply.body?.cancel();
      throw Error('Unavailable');
    }
    return readJson(reply, signal, 1024 * 1024);
  };
  if (app === 'camera') return { rows: catalog(app, await read('/api/cameras/schedules')), note: '' };
  if (app === 'dreame') {
    const data = record(await read('/api/v1/session'));
    const snapshot = gateway ? record(data.snapshot) : data;
    const device = gateway ? record(snapshot.device) : snapshot;
    const id = gateway ? device.id : device.device;
    if (typeof id !== 'string' || !dreameIdentity(id) || typeof device.name !== 'string') throw Error('No robot');
    const gen = snapshot.runtimeGeneration;
    if (gateway && (typeof gen !== 'string' || !dreameIdentity(gen))) throw Error('No context');
    const schedules = gateway
      ? await read('/api/v1/schedules?runtimeDevice=' + id + '&runtimeGeneration=' + gen)
      : data.list;
    return { rows: catalog(app, schedules, id, device.name), note: 'השואב שנבחר · ' + device.name };
  }
  if (app === 'switcher') {
    const devices = list(record(await read('/api/devices')).devices).filter(d => d.schedules === true);
    const rows: Row[] = [];
    let missing = 0;
    const queue = [...devices];
    async function worker() {
      while (queue.length) {
        const d = queue.shift()!;
        if (!d.online || typeof d.id !== 'string' || !validTarget('switcher', d.id)) {
          missing++;
          continue;
        }
        try {
          const data = await read('/api/devices/' + d.id + '/schedules', '/' + d.id);
          rows.push(...catalog('switcher', data, d.id, String(d.alias || d.name)));
        } catch {
          missing++;
        }
      }
    }
    await Promise.all([worker(), worker()]);
    return { rows, note: missing ? 'לא התקבלו נתונים מ־' + missing + ' מתגים' : '' };
  }
  const data = await read(app === 'lighting' ? '/api/lighting/schedules' : '/api/schedules');
  return { rows: catalog(app, data), note: app === 'aircare' && !record(data).fresh ? 'ממתין לסנכרון מטהרים' : '' };
}
type Result = { rows: Row[]; note: string; at: number; failed?: boolean };
type Target = { available: boolean; url: string };
const apps = Object.keys(names) as App[];
export function ScheduleCenter({
  targets,
  control = true,
}: {
  targets?: ReadonlyMap<string, Target>;
  control?: boolean;
}) {
  const allowed = apps.filter(a => !targets || targets.has(a));
  if (!allowed.length) return null;
  return <Center key={allowed.join(',') + control} allowed={allowed} control={control} targets={targets} />;
}
function Center({
  targets,
  allowed,
  control,
}: {
  targets: ReadonlyMap<string, Target> | undefined;
  allowed: App[];
  control: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<App | 'all'>('all');
  const [results, setResults] = useState<Partial<Record<App, Result>>>({});
  const [refresh, setRefresh] = useState(0);
  const [query, setQuery] = useState('');
  const gateway = !!targets;
  const sources = allowed.filter(a => !targets || targets.get(a)?.available).join(',');
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const signal = controller.signal;
    const active = new Set<App>();
    function update(full: boolean) {
      if (document.hidden) return;
      for (const app of apps) {
        if (!sources.split(',').includes(app) || active.has(app) || (!full && (app === 'dreame' || app === 'switcher')))
          continue;
        active.add(app);
        void load(app, gateway, AbortSignal.any([signal, AbortSignal.timeout(18000)]))
          .then(
            result => {
              if (!signal.aborted) setResults(old => ({ ...old, [app]: { ...result, at: Date.now() } }));
            },
            () => {
              if (!signal.aborted)
                setResults(old => ({
                  ...old,
                  [app]: { rows: old[app]?.rows ?? [], at: old[app]?.at ?? 0, failed: true, note: 'הקריאה נכשלה' },
                }));
            },
          )
          .finally(() => active.delete(app));
      }
    }
    const wake = () => update(true);
    wake();
    const timer = window.setInterval(() => update(false), 15000);
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('pageshow', wake);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('pageshow', wake);
    };
  }, [sources, open, gateway, refresh]);
  const selected = allowed.filter(a => filter === 'all' || filter === a);
  const available = (a: App) => !targets || targets.get(a)?.available;
  const href = (a: App, r?: Row) =>
    (targets?.get(a)?.url ?? '/apps/' + a).split('#')[0] +
    '#schedules' +
    (r ? '?' + new URLSearchParams({ id: r.id, device: r.device }) : '');
  const rows = selected
    .flatMap(app =>
      (results[app]?.rows ?? [])
        .filter(r => (r.title + ' ' + r.time + ' ' + r.repeat).includes(query.trim()))
        .map(r => ({ ...r, app })),
    )
    .sort(
      (a, b) =>
        (a.next ?? Infinity) - (b.next ?? Infinity) ||
        a.time.localeCompare(b.time) ||
        a.title.localeCompare(b.title, 'he'),
    );
  const complete = selected.every(
    a => available(a) && results[a] && !results[a]?.failed && (a === 'dreame' || !results[a]?.note),
  );
  return (
    <section className="schedule-center" aria-label="תזמוני הבית">
      <button type="button" className="schedule-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="calendar" />
        <span>
          <strong>תזמונים חכמים</strong>
          <small>לוחות הזמנים של מכשירי הבית</small>
        </span>
        <b aria-hidden="true">⌄</b>
      </button>
      {open && (
        <div className="schedule-body">
          <div className="schedule-tools">
            <div role="group" aria-label="סינון לפי אפליקציה">
              {(['all', ...allowed] as const).map(a => (
                <button type="button" key={a} aria-pressed={filter === a} onClick={() => setFilter(a)}>
                  {a === 'all' ? 'הכול' : names[a]}
                </button>
              ))}
            </div>
            <input
              type="search"
              aria-label="חיפוש בתזמונים"
              placeholder="חיפוש לפי שם או שעה"
              value={query}
              onChange={e => setQuery(e.target.value)}
            />
            <button
              type="button"
              onClick={() => {
                setResults(old =>
                  Object.fromEntries(Object.entries(old).map(([k, v]) => [k, { ...v, failed: true, note: 'מרענן…' }])),
                );
                setRefresh(n => n + 1);
              }}
              aria-label="רענון תזמונים"
            >
              <Icon name="refresh" />
            </button>
          </div>
          <div className="schedule-links">
            <strong>{control ? 'הוספה וניהול' : 'צפייה בלוח'}</strong>
            {selected.filter(available).map(a => (
              <a key={a} href={href(a)}>
                {control && <Icon name="plus" />}
                {names[a]}
              </a>
            ))}
          </div>
          {control && sources.split(',').includes('aircare') && <ThresholdPreview gateway={gateway} />}
          <div role="status">
            {selected.map(a => {
              const data = results[a];
              const note = !available(a) ? 'השירות אינו זמין' : (data?.note ?? 'טוען…');
              return note ? (
                <small key={a}>
                  {names[a]} · {note}
                  {data?.at && data.failed ? ' · מידע קודם מ־' + displayTime(data.at) : ''}
                </small>
              ) : null;
            })}
            {!rows.length && complete && <p>{query ? 'אין תוצאות לחיפוש הזה' : 'אין תזמונים ברשימה שנבחרה'}</p>}
          </div>
          <div className="schedule-rows">
            {rows.map(r => (
              <a key={JSON.stringify([r.app, r.device, r.id])} href={available(r.app) ? href(r.app, r) : undefined}>
                <bdi dir="ltr">{r.time}</bdi>
                <span>
                  <strong>{r.title}</strong>
                  <small>
                    {names[r.app]} · {r.repeat}
                  </small>
                </span>
                <span>
                  {available(r.app) && !results[r.app]?.failed ? r.state : 'מידע קודם'}
                  {r.next && <small>המועד הבא · {displayTime(r.next)}</small>}
                </span>
              </a>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
