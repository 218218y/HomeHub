import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { WeekdayPicker } from '../../shared/ui/react/WeekdayPicker.tsx';
import { WholeNumberInput } from '../../shared/ui/react/WholeNumberInput.tsx';
import { civil, limits, ruleApps, settable, type RuleApp } from '../../shared/contracts/home-rules.mts';
import { ActionFields, Choice, ReadingFields, type Devices } from './rule-fields.tsx';
import { endable, keeper, missing, ruleOf, scheduleOf, type Action, type Draft } from './rule-draft.ts';
import { appIcons, appNames, refusal, suggestedTitle } from './rule-words.ts';
import { changeRule, changeSchedule } from './rules-client.ts';
import type { Item } from './schedule-list.ts';

const uncertain = 'לא התקבל אישור לשמירה. בדקו ברשימה אם היא נקלטה, ונסו שוב אם לא.';
const repeats = [
  ['days', 'ימים קבועים'],
  ['date', 'תאריך אחד'],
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

function When({ draft, devices, change }: { draft: Draft; devices: Devices; change: (part: Partial<Draft>) => void }) {
  const { repeat, state } = draft;
  return (
    <section aria-labelledby="plan-when">
      <h3 id="plan-when">מתי</h3>
      <Choice label="סוג המועד" value={repeat} options={repeats} choose={repeat => change({ repeat })} />
      {repeat === 'state' ? (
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
        </div>
      )}
    </section>
  );
}

function Perform({
  draft,
  devices,
  apps,
  change,
}: {
  draft: Draft;
  devices: Devices;
  apps: readonly RuleApp[];
  change: (part: Partial<Draft>) => void;
}) {
  const { actions } = draft;
  const add = (app: RuleApp) => {
    const list = devices[app] ?? [];
    const set: Action['set'] = 'power' in settable[app] ? { power: true } : {};
    change({ actions: [...actions, { app, devices: list.length === 1 ? [list[0]!.id] : [], set }] });
  };
  return (
    <section aria-labelledby="plan-do">
      <h3 id="plan-do">מה לבצע</h3>
      {actions.map((action, index) => (
        <ActionFields
          key={index}
          action={action}
          devices={devices}
          change={next => change({ actions: actions.map((old, at) => (at === index ? next : old)) })}
          remove={() => change({ actions: actions.filter((_, at) => at !== index) })}
        />
      ))}
      {actions.length < limits.steps && (
        <div className="plan-add" role="group" aria-label="הוספת פעולה">
          {ruleApps
            .filter(app => apps.includes(app))
            .map(app => (
              <button key={app} type="button" onClick={() => add(app)}>
                <Icon name={appIcons[app]} />
                {appNames[app]}
              </button>
            ))}
        </div>
      )}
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
  close,
}: {
  initial: Draft;
  item?: Item | undefined;
  devices: Devices;
  apps: readonly RuleApp[];
  rules: boolean;
  close: (saved: boolean) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const requestKey = useRequestKey();
  useEffect(() => dialog.current?.showModal(), []);
  const name = useMemo(() => nameIn(devices, item), [devices, item]);
  const place = keeper(draft);
  const steps = draft.actions.flatMap(({ app, devices, set }) =>
    devices.map(id => ({ app, name: name(app, id), set })),
  );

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
    const problem = missing(draft, civil(Date.now()).date);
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
    close(true);
  }
  return (
    <dialog
      ref={dialog}
      className="plan-editor"
      aria-label={item ? 'עריכת תזמון' : 'תזמון חדש'}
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
          <h2>{item ? 'עריכת תזמון' : 'תזמון חדש'}</h2>
          <button type="button" className="icon-button" aria-label="סגירה" disabled={busy} onClick={() => close(false)}>
            <Icon name="close" />
          </button>
        </header>
        <div className="plan-form" inert={busy}>
          <When draft={draft} devices={devices} change={change} />
          <Perform draft={draft} devices={devices} apps={apps} change={change} />
          {rules && <Only draft={draft} devices={devices} change={change} />}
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
const sameSwitch = (item: Item, draft: Draft) => item.native?.devices[0] === draft.actions[0]?.devices[0];
