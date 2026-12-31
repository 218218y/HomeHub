import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { useConfirmation } from '../../shared/ui/react/useConfirmation.tsx';
import { civil, ruleApps, type RuleApp } from '../../shared/contracts/home-rules.mts';
import type { HomeSchedule } from './home-schedule-contract.mts';
import { RuleEditor, removeItem } from './rule-editor.tsx';
import { draftOfRule, draftOfSchedule, emptyDraft, placeOf, type Draft } from './rule-draft.ts';
import type { Devices } from './rule-fields.tsx';
import { ScheduleCard, UpcomingRow } from './schedule-card.tsx';
import { RunLog } from './schedule-runs.tsx';
import { appIcons, appNames, outcomeWords, refusal } from './rule-words.ts';
import {
  changeRule,
  changeSchedule,
  readDevices,
  readRules,
  readSchedules,
  runRule,
  type StoredRule,
} from './rules-client.ts';
import { scheduleItems, upcoming, type Item } from './schedule-list.ts';

const refreshMs = 30_000;
type Loaded = {
  schedules: Partial<Record<RuleApp, HomeSchedule[]>>;
  devices: Devices;
  rules: StoredRule[];
  /** What did not answer last time. What it told before is still shown. */
  silent: ReadonlySet<RuleApp | 'rules'>;
  read: boolean;
};
const nothing: Loaded = { schedules: {}, devices: {}, rules: [], silent: new Set(), read: false };

/** Reads every application on its own, so that one that does not answer hides none of the others. */
function useHomeSchedules(open: boolean, apps: string, withRules: boolean) {
  const [loaded, setLoaded] = useState(nothing);
  const read = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const { signal } = controller;
    let running: Promise<void> | undefined;
    async function all() {
      const silent = new Set<RuleApp | 'rules'>();
      const attempt = async (
        from: RuleApp | 'rules',
        task: () => Promise<Partial<Loaded> | ((old: Loaded) => Loaded)>,
      ) => {
        try {
          const next = await task();
          if (!signal.aborted) setLoaded(old => (typeof next === 'function' ? next(old) : { ...old, ...next }));
        } catch {
          silent.add(from);
        }
      };
      await Promise.all([
        ...(withRules
          ? [
              attempt('rules', async () => {
                const { connected, rules } = await readRules(signal);
                if (!connected) silent.add('rules');
                return { rules };
              }),
            ]
          : []),
        ...ruleApps
          .filter(app => apps.split(',').includes(app))
          .flatMap(app => [
            attempt(app, async () => {
              const devices = await readDevices(app, signal);
              return old => ({ ...old, devices: { ...old.devices, [app]: devices } });
            }),
            attempt(app, async () => {
              const schedules = app === 'camera' ? [] : await readSchedules(app, signal);
              return old => ({ ...old, schedules: { ...old.schedules, [app]: schedules } });
            }),
          ]),
      ]);
      if (!signal.aborted) setLoaded(old => ({ ...old, silent, read: true }));
    }
    read.current = async () => {
      // A reading that began before a change does not know of it.
      await running;
      if (!signal.aborted) await (running = all());
    };
    const tick = () => !document.hidden && void (running ??= all()).finally(() => (running = undefined));
    tick();
    const timer = window.setInterval(tick, refreshMs);
    document.addEventListener('visibilitychange', tick);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [open, apps, withRules]);
  return { loaded, reload: useCallback(() => read.current(), []) };
}

type Target = { available: boolean; url: string };
type Editing = { draft: Draft; item?: Item; prepared?: boolean };

/** The hash of a link that opens this part of the page, such as the one in the settings of a camera. */
const linked = () => (location.hash.startsWith('#schedules') ? new URLSearchParams(location.hash.slice(11)) : null);

export function Schedules({
  targets,
  control = true,
}: {
  /** Which applications this account may open, through the site. */
  targets?: ReadonlyMap<string, Target>;
  control?: boolean;
}) {
  const allowed = ruleApps.filter(app => !targets || targets.has(app));
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<RuleApp>();
  const [editing, setEditing] = useState<Editing>();
  const [notice, setNotice] = useState('');
  const section = useRef<HTMLElement>(null);
  const { ask, confirmation } = useConfirmation();
  const withRules = control && allowed.length === ruleApps.length;
  const { loaded, reload } = useHomeSchedules(open, allowed.join(), withRules);
  const { schedules, devices, rules, silent, read } = loaded;

  useEffect(() => {
    function follow() {
      const link = linked();
      if (!link) return;
      setOpen(true);
      const camera = link.get('camera');
      if (control && camera && /^[a-f0-9]{24}$/.test(camera)) {
        const draft = emptyDraft(civil(Date.now()).date);
        setEditing({ draft: { ...draft, actions: [{ app: 'camera', targets: [{ device: camera, set: {} }] }] } });
      }
      history.replaceState(null, '', location.pathname + location.search);
      section.current?.scrollIntoView({ block: 'start' });
    }
    follow();
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, [control]);

  const items = useMemo(() => {
    const names = (app: RuleApp, id: string) => devices[app]?.find(device => device.id === id)?.name;
    const rows = scheduleItems(Object.values(schedules).flat(), rules, names, Date.now());
    return filter ? rows.filter(({ steps }) => steps.some(({ app }) => app === filter)) : rows;
  }, [schedules, devices, rules, filter]);
  const soon = upcoming(items, Date.now());
  if (!allowed.length) return null;

  async function change(work: () => Promise<string>) {
    setNotice('');
    const message = await work().catch(() => 'לא התקבל אישור לשינוי. הרשימה נקראת מחדש.');
    await reload();
    setNotice(message);
  }
  const enable = ({ native, rule }: Item, enabled: boolean) =>
    change(async () => {
      if (rule) {
        const { result } = await changeRule(rule.id, rule.revision, { ...rule.value, enabled });
        return result === 'saved'
          ? ''
          : result === 'conflict'
            ? refusal('scheduleConflict')
            : 'אין כרגע חיבור לסנכרון.';
      }
      const { app, id, devices, version } = native!;
      const answer = await changeSchedule(app, { do: 'enable', id, device: devices[0]!, version, enabled });
      if (answer.result === 'refused') return refusal(answer.reason);
      return answer.result === 'saved' ? '' : 'לא התקבל אישור לשינוי. בדקו את המצב ברשימה.';
    });
  const remove = async (item: Item) => {
    if (await ask(`למחוק את ״${item.title}״?`)) await change(() => removeItem(item));
  };
  const run = async (item: Item) => {
    if (!(await ask(`להפעיל עכשיו את ״${item.title}״, בלי לבדוק את התנאים?`))) return;
    await change(async () => {
      const { outcomes = [] } = await runRule(item.rule!.id);
      const failed = outcomes.filter(outcome => outcome !== 'verified' && outcome !== 'sent');
      return failed.length ? [...new Set(failed.map(outcome => outcomeWords[outcome]))].join(' · ') : 'הפעולות בוצעו.';
    });
  };
  const edit = (item: Item) => {
    const today = civil(Date.now()).date;
    const draft = item.rule ? draftOfRule(item.rule, today) : draftOfSchedule(item.native!, today);
    if (draft) setEditing({ draft, item });
  };
  const link = ({ native }: Item) =>
    native &&
    `${(targets?.get(native.app)?.url ?? '/apps/' + native.app).split('#')[0]}#schedules?` +
      new URLSearchParams({ id: native.id, device: native.devices[0] ?? '' }).toString();
  const missing = [...silent].map(app => (app === 'rules' ? 'הכללים המשותפים' : appNames[app]));

  return (
    <section ref={section} className="plan" aria-label="תזמונים חכמים" data-open={open || undefined}>
      <header className="plan-head">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name="calendar" />
          <span>
            <strong>תזמונים חכמים</strong>
            <small>מה הבית עושה לבד, ומתי</small>
          </span>
          <Icon name="chevron-left" />
        </button>
        {open && control && (
          <button
            type="button"
            className="button primary"
            onClick={() => setEditing({ draft: emptyDraft(civil(Date.now()).date, placeOf(rules)) })}
          >
            <Icon name="plus" />
            תזמון חדש
          </button>
        )}
      </header>
      {open && (
        <div className="plan-body">
          <div className="plan-filter" role="group" aria-label="סינון לפי יישום">
            <button type="button" aria-pressed={!filter} onClick={() => setFilter(undefined)}>
              הכול
            </button>
            {allowed.map(app => (
              <button key={app} type="button" aria-pressed={filter === app} onClick={() => setFilter(app)}>
                <Icon name={appIcons[app]} />
                {appNames[app]}
              </button>
            ))}
          </div>
          <p className="plan-notice" role="status">
            {notice || (missing.length > 0 && `לא התקבלה כרגע תשובה מ: ${missing.join(', ')}`)}
          </p>
          {(soon.today.length > 0 || soon.tomorrow.length > 0) && (
            <div className="plan-soon">
              {(['today', 'tomorrow'] as const).map(
                day =>
                  soon[day].length > 0 && (
                    <section key={day} aria-label={day === 'today' ? 'היום' : 'מחר'}>
                      <h3>{day === 'today' ? 'היום' : 'מחר'}</h3>
                      <ol>
                        {soon[day].map(row => (
                          <UpcomingRow key={row.item.key + row.at} row={row} />
                        ))}
                      </ol>
                    </section>
                  ),
              )}
            </div>
          )}
          <div className="plan-cards">
            {items.map(item => (
              <ScheduleCard
                key={item.key}
                item={item}
                control={control}
                href={link(item)}
                enable={enabled => enable(item, enabled)}
                {...(control && (item.rule ?? draftOfSchedule(item.native!, '')) && { edit: () => edit(item) })}
                {...(control && (item.rule ?? item.native?.manage !== 'none') && { remove: () => void remove(item) })}
                {...(control && item.rule && { run: () => void run(item) })}
              />
            ))}
          </div>
          {!items.length && (
            <p className="plan-empty">
              {read ? 'אין כאן תזמונים. אפשר להוסיף בלחיצה על ״תזמון חדש״.' : 'קורא את התזמונים…'}
            </p>
          )}
          {withRules && <RunLog />}
        </div>
      )}
      {editing && (
        <RuleEditor
          key={String(editing.prepared)}
          initial={editing.draft}
          item={editing.item}
          devices={devices}
          apps={allowed}
          rules={withRules}
          prepared={editing.prepared ?? false}
          close={(saved, next) => {
            setEditing(next && { draft: next, prepared: true });
            if (saved) void change(async () => 'נשמר.');
          }}
        />
      )}
      {confirmation}
    </section>
  );
}
