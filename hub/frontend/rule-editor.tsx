import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { WeekdayPicker } from '../../shared/ui/react/WeekdayPicker.tsx';
import { WholeNumberInput } from '../../shared/ui/react/WholeNumberInput.tsx';
import { civil, limits, ruleApps, type RuleApp } from '../../shared/contracts/home-rules.mts';
import { ActionFields, Choice, ReadingFields, type Devices } from './rule-fields.tsx';
import { places, restMoments, type Place, type RestDays, type RestMoment } from '../../shared/contracts/rest-days.mts';
import { endable, joined, keeper, margin, missing, returning, ruleOf, scheduleOf, type Draft } from './rule-draft.ts';
import {
  appIcons,
  appNames,
  dateWords,
  occasionWords,
  placeNames,
  refusal,
  restNames,
  spanWords,
  suggestedTitle,
} from './rule-words.ts';
import { changeRule, changeSchedule } from './rules-client.ts';
import type { Item } from './schedule-list.ts';

const uncertain = 'לא התקבל אישור לשמירה. בדקו ברשימה אם היא נקלטה, ונסו שוב אם לא.';
const repeats = [
  ['days', 'ימים קבועים'],
  ['date', 'תאריך אחד'],
  ['rest', 'שבתות וחגים'],
  ['state', 'לפי מכשיר'],
] as const;

/** Removes an item from where it is kept. Tells what went wrong, or nothing. */
export async function removeItem({ native, rule }: Item): Promise<string> {
  try {
    if (rule) {
      const { result } = await changeRule(rule.id, rule.revision, null);
      return result === 'saved' ? '' : result === 'conflict' ? refusal('scheduleConflict') : 'אין כרגע חיבור לסנכרון.';
    }
    const { app, id, devices, version } = native!;
    const answer = await changeSchedule(app, { do: 'delete', id, device: devices[0]!, version });
    return answer.result === 'saved' ? '' : answer.result === 'refused' ? refusal(answer.reason) : uncertain;
  } catch {
    return uncertain;
  }
}

const edges = [
  ['before', 'לפני הכניסה'],
  ['after', 'אחרי היציאה'],
] as const;
const spans = [30, 60, 90, 120, 150, 180, 240, 300, 360, 480, 600, 720];

/** The next time, and the next holiday if it is not that one, so that whoever chooses sees what was chosen. */
function comingMoments(rest: Draft['rest']): RestMoment[] {
  const shown: RestMoment[] = [];
  for (const coming of restMoments({ kind: 'rest', ...rest }, Date.now())) {
    const holiday = coming.day !== 'shabbat';
    if (shown.length < 2 || holiday) shown.push(coming);
    if (shown.length > 2 || (shown.length > 1 && (rest.of === 'shabbat' || holiday))) return shown;
  }
  return shown;
}
function Span({
  label,
  from,
  minutes,
  change,
}: {
  label: string;
  from: number;
  minutes: number;
  change: (minutes: number) => void;
}) {
  return (
    <label>
      {label}
      <select value={minutes} onChange={event => change(Number(event.target.value))}>
        {[...new Set([...spans.filter(span => span >= from), minutes])].map(span => (
          <option key={span} value={span}>
            {spanWords(span)}
          </option>
        ))}
      </select>
    </label>
  );
}
function RestDaysFields({ days, change }: { days: RestDays; change: (days: RestDays) => void }) {
  const { of, whole, place } = days;
  return (
    <>
      <label>
        באילו ימים
        <select
          value={of}
          onChange={event => {
            const next = event.target.value as RestDays['of'];
            change({ of: next, whole: next !== 'shabbat' && (of === 'shabbat' || whole), place });
          }}
        >
          <option value="all">שבתות וחגים</option>
          <option value="shabbat">שבתות בלבד</option>
          <option value="holidays">חגים בלבד</option>
        </select>
      </label>
      {of !== 'shabbat' && (
        <label>
          חול המועד
          <select
            value={whole ? 'whole' : 'apart'}
            onChange={event => change({ of, whole: event.target.value === 'whole', place })}
          >
            <option value="whole">חלק מהחג</option>
            <option value="apart">כימי חול</option>
          </select>
        </label>
      )}
      <label>
        שקיעה לפי
        <select value={place} onChange={event => change({ of, whole, place: event.target.value as Place })}>
          {(Object.keys(places) as Place[]).map(place => (
            <option key={place} value={place}>
              {placeNames[place]}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}
function RestFields({ rest, change }: { rest: Draft['rest']; change: (rest: Draft['rest']) => void }) {
  const { edge, minutes } = rest;
  const before = edge === 'before';
  return (
    <>
      <Choice
        label="כניסה או יציאה"
        value={edge}
        options={edges}
        choose={edge => change({ ...rest, edge, minutes: edge === 'after' ? Math.max(minutes, 60) : minutes })}
      />
      <div className="plan-fields">
        <Span
          label={before ? 'כמה לפני השקיעה' : 'כמה אחרי השקיעה'}
          from={before ? 30 : 60}
          minutes={minutes}
          change={minutes => change({ ...rest, minutes })}
        />
        <RestDaysFields days={rest} change={days => change({ ...rest, ...days })} />
      </div>
      <div className="plan-next">
        <strong>המועדים הקרובים</strong>
        <ul>
          {comingMoments(rest).map(({ at, day }) => {
            const { date, time } = civil(at);
            return (
              <li key={at}>
                <bdi>{time}</bdi> {dateWords(date)} · {occasionWords(edge, day)}
              </li>
            );
          })}
        </ul>
        <small>ימי שבת וחג סמוכים נחשבים רצף אחד, ולא מתבצע דבר ביניהם.</small>
      </div>
    </>
  );
}

/** Chosen days are kept on Shabbat and holidays too, unless the person asked otherwise. */
function daysNote({ days, only }: Draft, rules: boolean): string {
  const left = only.find(part => part.kind === 'workdays');
  if (left) return `לא יפעל ב${restNames[left.of]}, לפי התנאי שבחרתם.`;
  const included = days & 64 ? 'כולל שבתות וחגים.' : 'כולל חגים שחלים בימים האלה.';
  return included + (rules ? ' כדי לדלג עליהם אפשר להוסיף למטה את התנאי ״לא בשבת ובחג״.' : '');
}

function When({
  draft,
  devices,
  rules,
  change,
}: {
  draft: Draft;
  devices: Devices;
  rules: boolean;
  change: (part: Partial<Draft>) => void;
}) {
  const { repeat, state } = draft;
  return (
    <section aria-labelledby="plan-when">
      <h3 id="plan-when">מתי</h3>
      <Choice label="סוג המועד" value={repeat} options={repeats} choose={repeat => change({ repeat })} />
      {repeat === 'rest' ? (
        <RestFields rest={draft.rest} change={rest => change({ rest })} />
      ) : repeat === 'state' ? (
        <>
          <ReadingFields
            reading={state}
            devices={devices}
            change={reading => change({ state: { ...reading, minutes: state.minutes } })}
          />
          <div className="plan-fields">
            <label>
              נמשך לפחות (דקות)
              <WholeNumberInput
                min={0}
                max={limits.minutes}
                value={state.minutes}
                change={minutes => change({ state: { ...state, minutes } })}
              />
            </label>
          </div>
        </>
      ) : (
        <>
          <div className="plan-fields">
            <label>
              שעה
              <input type="time" required value={draft.time} onChange={event => change({ time: event.target.value })} />
            </label>
            {repeat === 'date' && (
              <label>
                תאריך
                <input
                  type="date"
                  required
                  min={civil(Date.now()).date}
                  value={draft.date}
                  onChange={event => change({ date: event.target.value })}
                />
              </label>
            )}
            {endable(draft) && (
              <label>
                כיבוי בשעה (לא חובה)
                <input type="time" value={draft.end} onChange={event => change({ end: event.target.value })} />
              </label>
            )}
          </div>
          {repeat === 'days' && (
            <div className="plan-days">
              <WeekdayPicker
                label="ימים"
                chosen={day => Boolean(draft.days & (1 << ((day + 1) % 7)))}
                toggle={day => change({ days: draft.days ^ (1 << ((day + 1) % 7)) })}
              />
              <button type="button" onClick={() => change({ days: draft.days === 127 ? 0 : 127 })}>
                {draft.days === 127 ? 'נקה' : 'כל יום'}
              </button>
              {draft.days > 0 && <small>{daysNote(draft, rules)}</small>}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function Only({ draft, devices, change }: { draft: Draft; devices: Devices; change: (part: Partial<Draft>) => void }) {
  const { only } = draft;
  const replace = (index: number, next?: Draft['only'][number]) =>
    change({ only: only.flatMap((part, at) => (at === index ? (next ? [next] : []) : [part])) });
  return (
    <section aria-labelledby="plan-only">
      <h3 id="plan-only">
        רק אם <small>לא חובה</small>
      </h3>
      {only.map((part, index) => (
        <div className="plan-condition" key={index}>
          {part.kind === 'hours' ? (
            <div className="plan-fields">
              <label>
                משעה
                <input
                  type="time"
                  value={part.from}
                  onChange={event => replace(index, { ...part, from: event.target.value })}
                />
              </label>
              <label>
                עד שעה
                <input
                  type="time"
                  value={part.to}
                  onChange={event => replace(index, { ...part, to: event.target.value })}
                />
              </label>
            </div>
          ) : part.kind === 'workdays' ? (
            <div className="plan-fields">
              <Span
                label="כמה לפני השקיעה"
                from={30}
                minutes={part.before}
                change={before => replace(index, { ...part, before })}
              />
              <Span
                label="עד כמה אחרי השקיעה"
                from={60}
                minutes={part.after}
                change={after => replace(index, { ...part, after })}
              />
              <RestDaysFields days={part} change={days => replace(index, { ...part, ...days })} />
            </div>
          ) : (
            <ReadingFields
              reading={part}
              devices={devices}
              change={reading => replace(index, { kind: 'state', ...reading })}
            />
          )}
          <button type="button" className="icon-button" aria-label="הסרת התנאי" onClick={() => replace(index)}>
            <Icon name="close" />
          </button>
        </div>
      ))}
      {only.length < limits.conditions && (
        <div className="plan-add">
          <button type="button" onClick={() => change({ only: [...only, { kind: 'state' }] })}>
            <Icon name="plus" />
            מצב של מכשיר
          </button>
          <button
            type="button"
            onClick={() => change({ only: [...only, { kind: 'hours', from: '08:00', to: '20:00' }] })}
          >
            <Icon name="plus" />
            שעות ביממה
          </button>
          {draft.repeat !== 'rest' && !only.some(({ kind }) => kind === 'workdays') && (
            <button
              type="button"
              onClick={() => {
                const { of, whole, place } = draft.rest;
                change({ only: [...only, { kind: 'workdays', before: margin, after: margin, of, whole, place }] });
              }}
            >
              <Icon name="plus" />
              לא בשבת ובחג
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function Perform({
  draft,
  devices,
  apps,
  name,
  change,
}: {
  draft: Draft;
  devices: Devices;
  apps: readonly RuleApp[];
  name: (app: RuleApp, device: string) => string;
  change: (part: Partial<Draft>) => void;
}) {
  const { actions } = draft;
  const add = (app: RuleApp) => {
    const [only, ...others] = devices[app] ?? [];
    const targets = only && !others.length ? [{ device: only.id, set: joined(app, [], { ...only, choices: {} }) }] : [];
    change({ actions: [...actions, { app, targets }] });
  };
  return (
    <section aria-labelledby="plan-do">
      <h3 id="plan-do">מה לבצע</h3>
      {actions.map((action, index) => (
        <ActionFields
          key={action.app}
          action={action}
          devices={devices}
          name={name}
          change={next => change({ actions: actions.map((old, at) => (at === index ? next : old)) })}
          remove={() => change({ actions: actions.filter((_, at) => at !== index) })}
        />
      ))}
      <div className="plan-add" role="group" aria-label="הוספת פעולה">
        {ruleApps
          .filter(app => apps.includes(app) && !actions.some(action => action.app === app))
          .map(app => (
            <button key={app} type="button" onClick={() => add(app)}>
              <Icon name={appIcons[app]} />
              {appNames[app]}
            </button>
          ))}
      </div>
    </section>
  );
}

const nameIn = (devices: Devices, old?: Item) => (app: RuleApp, device: string) => {
  const kept = old?.rule?.value;
  const named = [...(kept?.do ?? []), ...(kept?.only ?? []), ...(kept ? [kept.when] : [])];
  const saved = named.find(part => 'device' in part && part.device === device);
  return devices[app]?.find(({ id }) => id === device)?.name ?? (saved && 'name' in saved ? saved.name : appNames[app]);
};

/** One request name for one content, so that pressing "save" again after a lost answer never saves twice. */
function useRequestKey() {
  const last = useRef({ content: '', key: '' });
  return (content: unknown) => {
    const written = JSON.stringify(content);
    if (last.current.content !== written) last.current = { content: written, key: crypto.randomUUID() };
    return last.current.key;
  };
}

/** The editor of one schedule or rule. `rules` tells whether this account may write rules of the whole home. */
export function RuleEditor({
  initial,
  item,
  devices,
  apps,
  rules,
  prepared = false,
  close,
}: {
  initial: Draft;
  item?: Item | undefined;
  devices: Devices;
  apps: readonly RuleApp[];
  rules: boolean;
  /** Whether this is the other edge of what was saved just now. */
  prepared?: boolean;
  close: (saved: boolean, next?: Draft) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [message, setMessage] = useState('');
  const [both, setBoth] = useState(!item && !prepared);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const requestKey = useRequestKey();
  useEffect(() => dialog.current?.showModal(), []);
  const name = useMemo(() => nameIn(devices, item), [devices, item]);
  const place = keeper(draft);
  const steps = draft.actions.flatMap(({ app, targets }) =>
    targets.map(({ device, set }) => ({ app, name: name(app, device), set })),
  );

  const other = restNames[draft.rest.of];
  const heading = item
    ? 'עריכת תזמון'
    : prepared
      ? `ומה ב${draft.rest.edge === 'after' ? 'מוצאי' : 'ערב'} ${other}?`
      : 'תזמון חדש';
  const change = (part: Partial<Draft>) => {
    setMessage('');
    setDraft(old => ({ ...old, ...part }));
  };
  async function write(): Promise<string> {
    if (!place) {
      const value = ruleOf(draft, name);
      const { id, revision } = item?.rule ?? { id: requestKey(value), revision: 0 };
      const { result } = await changeRule(id, revision, value);
      if (result === 'conflict') return refusal('scheduleConflict');
      if (result === 'full') return `אפשר לשמור עד ${limits.rules} כללים בבית.`;
      return result === 'saved' ? '' : 'אין כרגע חיבור לסנכרון. הכלל לא נשמר.';
    }
    const value = scheduleOf(draft, name);
    const old = item?.native?.app === place ? item.native : undefined;
    // A switch keeps its own schedules, so one of another switch is another schedule.
    const same = old && (place !== 'switcher' || old.devices[0] === value.devices[0]) ? old : undefined;
    const answer = await changeSchedule(
      place,
      same
        ? { do: 'edit', id: same.id, device: same.devices[0]!, version: same.version, value }
        : { do: 'create', key: requestKey(value), value },
    );
    if (answer.result === 'refused') return refusal(answer.reason);
    return answer.result === 'saved' ? '' : uncertain;
  }
  async function save() {
    const problem = missing(draft, civil(Date.now()).date, name);
    if (problem) return setMessage(problem);
    if (!place && !rules) return setMessage('כלל שמשלב כמה מכשירים או תנאים נשמר רק מחשבון שמפעיל את כל היישומים.');
    setBusy(true);
    const failed = await write().catch(() => uncertain);
    if (failed) {
      setBusy(false);
      return setMessage(failed);
    }
    // What was kept in one place and is now kept in another must not run twice.
    const stayed =
      item && (place ? item.native?.app === place && (place !== 'switcher' || sameSwitch(item, draft)) : item.rule);
    if (item && !stayed) {
      const left = await removeItem(item);
      if (left) {
        setBusy(false);
        return setMessage('התזמון החדש נשמר, אבל הקודם לא הוסר. מחקו אותו מהרשימה.');
      }
    }
    close(true, both && draft.repeat === 'rest' ? returning(draft) : undefined);
  }
  return (
    <dialog
      ref={dialog}
      className="plan-editor"
      aria-label={heading}
      onCancel={event => {
        event.preventDefault();
        if (!busy) close(false);
      }}
    >
      <form
        method="dialog"
        noValidate
        onSubmit={event => {
          event.preventDefault();
          void save();
        }}
      >
        <header>
          <h2>{heading}</h2>
          <button type="button" className="icon-button" aria-label="סגירה" disabled={busy} onClick={() => close(false)}>
            <Icon name="close" />
          </button>
        </header>
        <div className="plan-form" inert={busy}>
          {prepared && (
            <p className="plan-prepared">
              התזמון הראשון נשמר. הכנו את ההחזרה לאותם מכשירים: בדקו, שנו לפי הצורך ושמרו. אם אין בה צורך, אפשר לסגור.
            </p>
          )}
          <When draft={draft} devices={devices} rules={rules} change={change} />
          <Perform draft={draft} devices={devices} apps={apps} name={name} change={change} />
          {rules && <Only draft={draft} devices={devices} change={change} />}
          {!item && !prepared && draft.repeat === 'rest' && (
            <label className="plan-check">
              <input type="checkbox" checked={both} onChange={event => setBoth(event.target.checked)} />
              <span>
                אחרי השמירה להכין גם את ההחזרה ב{draft.rest.edge === 'before' ? 'מוצאי' : 'ערב'} {other}
              </span>
            </label>
          )}
          <label className="plan-name">
            שם
            <input
              maxLength={64}
              value={draft.title}
              placeholder={suggestedTitle(steps) || 'ייקבע לפי הפעולה'}
              onChange={event => change({ title: event.target.value })}
            />
          </label>
        </div>
        <footer>
          <p role="status" data-problem={message ? '' : undefined}>
            {message ||
              (place
                ? `יופיע גם בתזמונים של ${appNames[place]}`
                : draft.actions.length > 0 && 'כלל משותף לכל מחשבי הבית')}
          </p>
          <button className="button primary" disabled={busy}>
            {busy ? 'שומר…' : 'שמירה'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
const sameSwitch = (item: Item, draft: Draft) => item.native?.devices[0] === draft.actions[0]?.targets[0]?.device;
