import { useEffect, useState } from 'react';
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
import { tidy, type Action, type PartialReading } from './rule-draft.ts';
import {
  appIcons,
  appNames,
  readingLabel,
  readingUnit,
  readingValue,
  settingHint,
  settingLabel,
  settingUnit,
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

type Offer = { fields: string[]; choices: Partial<Record<string, readonly Value[]>>; state?: 'reading' | 'silent' };
/** What all the chosen devices can do. A camera tells it only when it is asked. */
function useOffer({ app, devices: chosen }: Action, devices: Devices): Offer {
  const cameras = app === 'camera' ? chosen.join() : '';
  const [asked, setAsked] = useState<{ cameras: string; answers: (CameraField[] | null)[] | null }>();
  useEffect(() => {
    if (!cameras) return;
    const controller = new AbortController();
    void Promise.all(cameras.split(',').map(key => readCamera(key, controller.signal))).then(
      answers => setAsked({ cameras, answers }),
      () => !controller.signal.aborted && setAsked({ cameras, answers: null }),
    );
    return () => controller.abort();
  }, [cameras]);
  const rows = chosen.map(id => devices[app]?.find(device => device.id === id));
  const shared = Object.keys(settable[app]).filter(field => rows.every(row => !row || row.can.includes(field)));
  if (app !== 'camera' || !chosen.length) return { fields: shared, choices: {} };
  const power = shared.filter(field => field === 'power');
  if (asked?.cameras !== cameras) return { fields: power, choices: {}, state: 'reading' };
  if (!asked.answers) return { fields: power, choices: {}, state: 'silent' };
  const answers = asked.answers.map(answer => answer ?? []);
  const fields = shared.filter(
    field => field === 'power' || answers.every(answer => answer.some(row => row.field === field)),
  );
  const choices = Object.fromEntries(
    fields.map(field => {
      const lists = answers.map(answer => answer.find(row => row.field === field)?.choices ?? []);
      return [field, (lists[0] ?? []).filter(value => lists.every(list => list.includes(value)))];
    }),
  );
  return { fields, choices };
}

/** One setting. Without a value it is left as it is. */
function SettingField({
  app,
  field,
  value,
  choices,
  change,
}: {
  app: RuleApp;
  field: string;
  value: Value | undefined;
  choices: readonly Value[] | undefined;
  change: (value: Value | undefined) => void;
}) {
  const kind = settable[app][field]!;
  const label = settingLabel(app, field);
  const values = kind.kind === 'flag' ? [true, false] : kind.kind === 'choice' ? kind.values : (choices ?? []);
  const offered = kind.kind === 'choice' && choices?.length ? values.filter(value => choices.includes(value)) : values;
  if (offered.length)
    return (
      <label title={settingHint(app, field)}>
        {label}
        <select
          value={value === undefined ? '' : String(value)}
          onChange={event => change(offered.find(option => String(option) === event.target.value))}
        >
          <option value="">ללא שינוי</option>
          {offered.map(option => (
            <option key={String(option)} value={String(option)}>
              {valueLabel(app, field, option)}
            </option>
          ))}
        </select>
      </label>
    );
  if (kind.kind !== 'number') return null;
  return (
    <label title={settingHint(app, field)}>
      {label}
      {settingUnit(app, field) && ` (${settingUnit(app, field).trim()})`}
      <input
        type="number"
        inputMode="numeric"
        min={kind.min}
        max={kind.max}
        placeholder="ללא שינוי"
        value={typeof value === 'number' ? value : ''}
        onChange={event => change(event.target.value === '' ? undefined : Number(event.target.value))}
      />
    </label>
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
const robotRuns = ['start', 'pause', 'resume', 'dock', 'stop'].map(
  run => [run, valueLabel('dreame', 'run', run)] as const,
);
const channels = ['power', 'main_power', 'ambient_power'];

export function ActionFields({
  action,
  devices,
  change,
  remove,
}: {
  action: Action;
  devices: Devices;
  change: (action: Action) => void;
  remove: () => void;
}) {
  const { app, set } = action;
  const offer = useOffer(action, devices);
  const list = devices[app] ?? [];
  const write = (field: string, value: Value | undefined) => {
    const { [field]: _, ...rest } = set;
    change({ ...action, set: tidy(app, value === undefined ? rest : { ...rest, [field]: value }) });
  };
  const probe = (field: string) => field in set || field in tidy(app, { ...set, [field]: sample(app, field) });
  const fields = offer.fields.filter(field => !channels.includes(field) && field !== 'run' && probe(field));
  const rest = fields.filter(field => seldom[app]?.includes(field));
  const field = (name: string) => (
    <SettingField
      key={name}
      app={app}
      field={name}
      value={set[name]}
      choices={offer.choices[name]}
      change={value => write(name, value)}
    />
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
            aria-pressed={action.devices.includes(id)}
            onClick={() =>
              change({
                ...action,
                devices: action.devices.includes(id) ? action.devices.filter(x => x !== id) : [...action.devices, id],
              })
            }
          >
            {name}
          </button>
        ))}
        {!list.length && <small>המכשירים של היישום הזה אינם זמינים כרגע</small>}
      </div>
      {action.devices.length > 0 && (
        <>
          {channels
            .filter(name => offer.fields.includes(name))
            .map(name => (
              <div className="plan-power" key={name}>
                {name !== 'power' && <span>{settingLabel(app, name)}</span>}
                <Choice
                  label={settingLabel(app, name)}
                  value={set[name] === undefined ? 'same' : set[name] ? 'on' : 'off'}
                  options={[
                    ['on', 'הדלקה'],
                    ['off', 'כיבוי'],
                    ...(app === 'switcher' ? [] : [['same', 'ללא שינוי'] as const]),
                  ]}
                  choose={value => write(name, value === 'same' ? undefined : value === 'on')}
                />
              </div>
            ))}
          {app === 'dreame' && (
            <Choice
              label="פעולת השואב"
              value={typeof set.run === 'string' ? set.run : undefined}
              options={robotRuns}
              choose={value => write('run', value)}
            />
          )}
          <div className="plan-fields">{fields.filter(name => !rest.includes(name)).map(field)}</div>
          {rest.length > 0 && (
            <details open={rest.some(name => name in set) || undefined}>
              <summary>הגדרות נוספות</summary>
              <div className="plan-fields">{rest.map(field)}</div>
            </details>
          )}
          {offer.state === 'reading' && <small role="status">קורא מהמצלמה אילו הגדרות אפשר לשנות…</small>}
          {offer.state === 'silent' && <small role="status">המצלמה לא ענתה, ולכן מוצגים כרגע רק הדלקה וכיבוי.</small>}
        </>
      )}
    </article>
  );
}
function sample(app: RuleApp, field: string): Value {
  const kind = settable[app][field]!;
  return kind.kind === 'flag' ? true : kind.kind === 'number' ? kind.min : kind.values[0]!;
}
