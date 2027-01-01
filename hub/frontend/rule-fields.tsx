import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { WholeNumberInput } from '../../shared/ui/react/WholeNumberInput.tsx';
import {
  isDevice,
  isRuleApp,
  readable,
  ruleApps,
  settable,
  type Operator,
  type RuleApp,
  type Value,
} from '../../shared/contracts/home-rules.mts';
import { alike, joined, tidy, told, type Action, type Offer, type PartialReading, type Target } from './rule-draft.ts';
import {
  appIcons,
  appNames,
  readingLabel,
  readingUnit,
  readingValue,
  settingHint,
  settingLabel,
  settingUnit,
  stepWords,
  valueLabel,
} from './rule-words.ts';
import { readCamera, type CameraField, type RuleDevice } from './rules-client.ts';

export type Devices = Partial<Record<RuleApp, RuleDevice[]>>;

/** A few choices side by side. */
export function Choice<T extends string>({
  label,
  value,
  options,
  choose,
}: {
  label: string;
  value: T | undefined;
  options: readonly (readonly [T, string])[];
  choose: (value: T) => void;
}) {
  return (
    <div className="plan-choice" role="group" aria-label={label}>
      {options.map(([option, name]) => (
        <button key={option} type="button" aria-pressed={value === option} onClick={() => choose(option)}>
          {name}
        </button>
      ))}
    </div>
  );
}

const powerWords = { is: { true: 'דולק', false: 'כבוי' } } as const;
/** What a device reports, against a value: for a rule that waits for it, and for a condition. */
export function ReadingFields({
  reading,
  devices,
  change,
}: {
  reading: PartialReading;
  devices: Devices;
  change: (reading: PartialReading) => void;
}) {
  const { app, device, field, op, value } = reading;
  const kind = app && field ? readable[app][field] : undefined;
  const fields = app ? Object.keys(readable[app]) : [];
  const pick = (next: string) => {
    if (!app) return;
    const kind = readable[app][next]!;
    const first = kind.kind === 'flag' ? true : kind.kind === 'choice' ? kind.values[0] : undefined;
    const base = { app, device: device!, field: next };
    change({ ...base, op: kind.kind === 'number' ? 'above' : 'is', ...(first !== undefined && { value: first }) });
  };
  return (
    <div className="plan-fields">
      <label>
        מכשיר
        <select
          value={app && device ? app + '/' + device : ''}
          onChange={event => {
            const [app, device] = event.target.value.split('/');
            if (!isRuleApp(app) || !isDevice(app, device)) return;
            change(app === reading.app ? { ...reading, device } : { app, device });
          }}
        >
          <option value="" disabled>
            בחירת מכשיר
          </option>
          {ruleApps
            .filter(app => Object.keys(readable[app]).length && devices[app]?.length)
            .map(app => (
              <optgroup key={app} label={appNames[app]}>
                {devices[app]!.map(({ id, name }) => (
                  <option key={id} value={app + '/' + id}>
                    {name}
                  </option>
                ))}
              </optgroup>
            ))}
        </select>
      </label>
      {app && (
        <label>
          מה בודקים
          <select value={field ?? ''} onChange={event => pick(event.target.value)}>
            <option value="" disabled>
              בחירה
            </option>
            {fields.map(field => (
              <option key={field} value={field}>
                {field === 'power' ? 'דולק או כבוי' : readingLabel(app, field)}
              </option>
            ))}
          </select>
        </label>
      )}
      {app && field && kind?.kind === 'flag' && (
        <Choice
          label="המצב"
          value={value === false ? 'false' : 'true'}
          options={Object.entries(powerWords.is) as ['true' | 'false', string][]}
          choose={next => change({ ...reading, value: next === 'true' })}
        />
      )}
      {app && field && kind?.kind === 'choice' && (
        <label>
          המצב
          <select
            value={String(value)}
            onChange={event => change({ ...reading, value: kind.values.find(v => String(v) === event.target.value)! })}
          >
            {kind.values.map(value => (
              <option key={String(value)} value={String(value)}>
                {readingValue(app, field, value)}
              </option>
            ))}
          </select>
        </label>
      )}
      {app && field && kind?.kind === 'number' && (
        <>
          <label>
            ערך{readingUnit(app, field) && ` (${readingUnit(app, field).trim()})`}
            <WholeNumberInput
              min={kind.min}
              max={kind.max}
              required
              value={typeof value === 'number' ? value : ''}
              change={value => change({ ...reading, value })}
            />
          </label>
          <Choice<Operator>
            label="הגבול"
            value={op}
            options={[
              ['above', 'ומעלה'],
              ['below', 'ומטה'],
            ]}
            choose={op => change({ ...reading, op })}
          />
        </>
      )}
    </div>
  );
}

type Answers = Record<string, CameraField[] | 'silent'>;
/** What each chosen camera lets a rule set. A camera tells it only when it is asked, two of them at a time. */
function useCameraAnswers(cameras: readonly string[]) {
  const [answers, setAnswers] = useState<Answers>({});
  const mounted = useRef<{ signal: AbortSignal; asking: Set<string> }>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    mounted.current = { signal: controller.signal, asking: new Set() };
    return () => controller.abort();
  }, []);
  const next = cameras
    .filter(key => !answers[key])
    .slice(0, 2)
    .join();
  useEffect(() => {
    const { signal, asking } = mounted.current!;
    for (const key of next ? next.split(',') : []) {
      if (asking.has(key)) continue;
      asking.add(key);
      void readCamera(key, signal)
        .then(
          fields => fields ?? [],
          () => 'silent' as const,
        )
        .then(answer => {
          asking.delete(key);
          if (!signal.aborted) setAnswers(old => ({ ...old, [key]: answer }));
        });
    }
  }, [next]);
  /** Asks those that did not answer once more. */
  const again = () =>
    setAnswers(old => Object.fromEntries(Object.entries(old).filter(([, answer]) => answer !== 'silent')));
  return { answers, again };
}

type State = 'reading' | 'silent' | undefined;
/** What one device can be told. One that does not tell keeps what it was told before. */
function offerOf(app: RuleApp, { device, set }: Target, devices: Devices, answers: Answers): Offer & { state: State } {
  const row = devices[app]?.find(({ id }) => id === device);
  const kept = Object.keys(set);
  if (!row) return { can: kept, choices: {}, state: undefined };
  if (app !== 'camera') return { can: row.can, choices: {}, state: undefined };
  const answer = answers[device];
  const power = row.can.filter(field => field === 'power');
  if (!answer || answer === 'silent') return { can: [...power, ...kept], choices: {}, state: answer ?? 'reading' };
  const fields = answer.filter(({ field }) => field !== 'power' && row.can.includes(field));
  return {
    can: [...power, ...fields.map(({ field }) => field)],
    choices: Object.fromEntries(fields.map(({ field, choices }) => [field, choices])),
    state: undefined,
  };
}

/** One setting, for all the devices that it is shown for. */
type Setting = {
  field: string;
  /** Undefined where nothing is told, and where the devices are told different things. */
  value: Value | undefined;
  mixed: boolean;
  /** The values that all of them take, or nothing where any value will do. */
  choices: readonly Value[] | undefined;
  has: string[];
  lacks: string[];
};
/** Tells that only some of the devices have the setting, and which. */
function Partly({ has, lacks }: Pick<Setting, 'has' | 'lacks'>) {
  if (!lacks.length) return null;
  const note = `ישתנה רק ב: ${has.join(', ')}. ההגדרה אינה קיימת ב: ${lacks.join(', ')}.`;
  return (
    <details className="plan-partly">
      <summary title={note} aria-label={`קיים רק בחלק מהמכשירים, ${has.length} מתוך ${has.length + lacks.length}`}>
        <Icon name="info" />
        {has.length}/{has.length + lacks.length}
      </summary>
      <small>{note}</small>
    </details>
  );
}

/** Without a value the setting is left as it is. */
function SettingField({
  app,
  setting,
  change,
}: {
  app: RuleApp;
  setting: Setting;
  change: (value: Value | undefined) => void;
}) {
  const { field, value, mixed, choices } = setting;
  const kind = settable[app][field]!;
  const label = settingLabel(app, field);
  const values = kind.kind === 'flag' ? [true, false] : kind.kind === 'choice' ? kind.values : (choices ?? []);
  const offered = kind.kind === 'choice' && choices ? values.filter(value => choices.includes(value)) : values;
  const typed = kind.kind === 'number' && !choices;
  return (
    <div className="plan-field">
      <label title={settingHint(app, field)}>
        {label}
        {typed && settingUnit(app, field) && ` (${settingUnit(app, field).trim()})`}
        {typed ? (
          <input
            type="number"
            inputMode="numeric"
            min={kind.min}
            max={kind.max}
            placeholder={mixed ? 'ערכים שונים' : 'ללא שינוי'}
            value={typeof value === 'number' ? value : ''}
            onChange={event => change(event.target.value === '' ? undefined : Number(event.target.value))}
          />
        ) : (
          <select
            value={mixed ? 'mixed' : value === undefined ? '' : String(value)}
            onChange={event => change(offered.find(option => String(option) === event.target.value))}
          >
            {mixed && (
              <option value="mixed" disabled>
                ערכים שונים
              </option>
            )}
            <option value="">ללא שינוי</option>
            {offered.map(option => (
              <option key={String(option)} value={String(option)}>
                {valueLabel(app, field, option)}
              </option>
            ))}
          </select>
        )}
      </label>
      <Partly {...setting} />
    </div>
  );
}

/** What is seldom scheduled waits behind a button. */
const seldom: Partial<Record<RuleApp, string[]>> = {
  climate: ['vertical', 'horizontal', 'quiet', 'turbo', 'sleep', 'energy', 'display'],
  aircare: ['anion', 'sound', 'childLock', 'brightness'],
  camera: [
    ...['detectMotion', 'detectPets', 'detectCrying', 'detectSound', 'detectionSensitivity', 'alarmInterval'],
    ...['lowLightColor', 'wideDynamicRange', 'dualHDR', 'hdrMode', 'indicatorLight', 'timeWatermark', 'aiFrame'],
    ...['speakerMute', 'speakerVolume'],
  ],
};
const robotRuns = [
  ...['start', 'pause', 'resume', 'dock', 'stop'].map(run => [run, valueLabel('dreame', 'run', run)] as const),
  ['same', 'ללא שינוי'] as const,
];
const channels = ['power', 'main_power', 'ambient_power'];

export function ActionFields({
  action,
  devices,
  name,
  change,
  remove,
}: {
  action: Action;
  devices: Devices;
  name: (app: RuleApp, device: string) => string;
  change: (action: Action) => void;
  remove: () => void;
}) {
  const { app } = action;
  const [chosen, setChosen] = useState('');
  const { answers, again } = useCameraAnswers(app === 'camera' ? action.targets.map(({ device }) => device) : []);
  const offerFor = (target: Target) => offerOf(app, target, devices, answers);
  const targets = action.targets.map(target => ({ ...target, offer: offerFor(target) }));
  // A device that is not found now is still in the schedule, and can be taken out of it.
  const known = devices[app] ?? [];
  const list = [
    ...known,
    ...targets
      .filter(({ device }) => !known.some(({ id }) => id === device))
      .map(({ device }) => ({ id: device, name: name(app, device) })),
  ];
  const named = (some: readonly Target[]) => some.map(({ device }) => name(app, device));
  const silent = targets.filter(({ offer }) => offer.state === 'silent');

  // A camera that joined the others is told the same as they are, once it is known which of it the camera has. One that
  // does not answer can still be turned on and off, and otherwise it goes on waiting.
  const others = targets.filter(({ joining }) => !joining);
  const settled = targets.map(({ device, set, joining, offer }): Target => {
    if (!joining) return { device, set };
    const now = offer.state === 'reading' ? {} : tidy(app, { ...joined(app, others, offer), ...set });
    return !offer.state || Object.keys(now).length ? { device, set: now } : { device, set, joining };
  });
  const answered = settled.some(({ joining }, index) => joining !== targets[index]!.joining);
  useEffect(() => {
    if (answered) change({ app, targets: settled });
  });

  const toggle = (device: string) => {
    if (targets.some(target => target.device === device))
      return change({ app, targets: action.targets.filter(target => target.device !== device) });
    const target: Target = { device, set: {} };
    const offer = offerFor(target);
    const set = joined(app, others, offer);
    change({ app, targets: [...action.targets, { device, set, ...(offer.state && { joining: true }) }] });
  };

  const alone = targets.filter(({ device }) => device === chosen);
  const aimed = alone.length ? alone : targets;
  const write = (field: string, value: Value | undefined) =>
    change({
      app,
      targets: targets.map(({ offer, ...target }) =>
        aimed.some(({ device }) => device === target.device) ? told(app, target, offer, field, value) : target,
      ),
    });
  const makesSense = (field: string, { set }: Target) =>
    field in set || field in tidy(app, { ...set, [field]: sample(app, field) });
  const settings = Object.keys(settable[app]).flatMap((field): Setting[] => {
    const having = aimed.filter(({ offer }) => offer.can.includes(field));
    const open = having.filter(target => makesSense(field, target));
    if (!open.length) return [];
    const [value, ...others] = open.map(({ set }) => set[field]);
    const mixed = others.some(other => other !== value);
    const lists = having.flatMap(({ offer }) => (offer.choices[field]?.length ? [offer.choices[field]] : []));
    const [first, ...more] = lists;
    const choices = first?.filter(option => more.every(options => options.includes(option)));
    const lacking = aimed.filter(({ offer }) => !offer.state && !offer.can.includes(field));
    return [{ field, value: mixed ? undefined : value, mixed, choices, has: named(having), lacks: named(lacking) }];
  });
  const fields = settings.filter(({ field }) => !channels.includes(field) && field !== 'run');
  const rest = fields.filter(({ field }) => seldom[app]?.includes(field));
  const drawn = (setting: Setting) => (
    <SettingField key={setting.field} app={app} setting={setting} change={value => write(setting.field, value)} />
  );
  return (
    <article className={'plan-action app-' + app}>
      <header>
        <Icon name={appIcons[app]} />
        <strong>{appNames[app]}</strong>
        <button type="button" className="icon-button" aria-label="הסרת הפעולה" onClick={remove}>
          <Icon name="close" />
        </button>
      </header>
      <div className="plan-devices" role="group" aria-label="מכשירים">
        {list.map(({ id, name }) => (
          <button
            key={id}
            type="button"
            aria-pressed={targets.some(({ device }) => device === id)}
            onClick={() => toggle(id)}
          >
            {name}
          </button>
        ))}
        {!known.length && <small>המכשירים של היישום הזה אינם זמינים כרגע</small>}
      </div>
      {targets.length > 1 && (
        <label className="plan-aim">
          ההגדרות שלמטה הן עבור
          <select value={alone.length ? chosen : ''} onChange={event => setChosen(event.target.value)}>
            <option value="">כל המכשירים שנבחרו ({targets.length})</option>
            {targets.map(({ device }) => (
              <option key={device} value={device}>
                {name(app, device)} בלבד
              </option>
            ))}
          </select>
        </label>
      )}
      {targets.length > 0 && (
        <>
          {settings
            .filter(({ field }) => channels.includes(field))
            .map(setting => (
              <div className="plan-power" key={setting.field}>
                {setting.field !== 'power' && <span>{settingLabel(app, setting.field)}</span>}
                <Choice
                  label={settingLabel(app, setting.field)}
                  value={
                    setting.mixed ? undefined : setting.value === undefined ? 'same' : setting.value ? 'on' : 'off'
                  }
                  options={[
                    ['on', 'הדלקה'],
                    ['off', 'כיבוי'],
                    ...(app === 'switcher' ? [] : [['same', 'ללא שינוי'] as const]),
                  ]}
                  choose={value => write(setting.field, value === 'same' ? undefined : value === 'on')}
                />
                <Partly {...setting} />
              </div>
            ))}
          {settings
            .filter(({ field }) => field === 'run')
            .map(({ value }) => (
              <Choice
                key="run"
                label="פעולת השואב"
                value={typeof value === 'string' ? value : 'same'}
                options={robotRuns}
                choose={value => write('run', value === 'same' ? undefined : value)}
              />
            ))}
          <div className="plan-fields">{fields.filter(setting => !rest.includes(setting)).map(drawn)}</div>
          {rest.length > 0 && (
            <details open={rest.some(({ value, mixed }) => mixed || value !== undefined) || undefined}>
              <summary>הגדרות נוספות</summary>
              <div className="plan-fields">{rest.map(drawn)}</div>
            </details>
          )}
          {targets.some(({ offer }) => offer.state === 'reading') && (
            <small role="status">קורא מהמצלמות אילו הגדרות אפשר לשנות…</small>
          )}
          {silent.length > 0 && (
            <small role="status" className="plan-silent">
              לא התקבלה תשובה מ: {named(silent).join(', ')}. ההגדרות שלהן יוצגו אחרי שיענו.
              <button type="button" onClick={again}>
                לנסות שוב
              </button>
            </small>
          )}
          {!alike(targets) && (
            <ul className="plan-each" aria-label="מה יבוצע בכל מכשיר">
              {targets.map(({ device, set, joining }) => (
                <li key={device}>
                  <strong>{name(app, device)}</strong>{' '}
                  {joining ? 'ממתין לתשובה' : stepWords(app, set) || 'לא נבחר מה לבצע'}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </article>
  );
}
function sample(app: RuleApp, field: string): Value {
  const kind = settable[app][field]!;
  return kind.kind === 'flag' ? true : kind.kind === 'number' ? kind.min : kind.values[0]!;
}
