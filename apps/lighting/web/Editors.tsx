import { useState } from 'react';
import type { Dispatch, FormEvent, SetStateAction } from 'react';
import { WeekdayPicker, weekOrder } from '../../../shared/ui/react/WeekdayPicker.tsx';
import { actions, colorNumber, hex } from './contracts.ts';
import type { Action, LampState, Profile, Rule, Schedule } from './contracts.ts';

const number = (form: FormData, name: string) => Number(form.get(name));
const text = (form: FormData, name: string) => String(form.get(name) ?? '');
const titles: Record<string, string> = {
  on: 'הדלקת הכול',
  off: 'כיבוי מלא',
  main: 'ראשית בלבד',
  ambient: 'הילה בלבד',
  'main-off': 'כיבוי הראשית',
  'ambient-off': 'כיבוי ההילה',
  'main-level': 'עוצמת הראשית',
  'ambient-level': 'עוצמת ההילה',
  'ambient-color': 'צבע ההילה',
  existing: 'הפעולה השמורה',
};

export const icons: Record<string, string> = { sun: 'שמש', moon: 'ירח', work: 'עבודה', color: 'צבע' };

export function ProfileEditor({
  existing,
  state,
  busy,
  canPreview,
  save,
  preview,
  close,
}: {
  existing?: Profile;
  state: LampState;
  busy: boolean;
  canPreview: boolean;
  save: (profile: Omit<Profile, 'id'>) => void;
  preview: (action: Action) => void;
  close: () => void;
}) {
  const initial = existing?.action ?? state;
  const [main, setMain] = useState(initial.main_power !== false);
  const [ambient, setAmbient] = useState(initial.ambient_power === true);
  const [night, setNight] = useState(initial.main_night ?? false);
  const [color, setColor] = useState(
    initial.ambient_kelvin ? 'white' : initial.ambient_hue !== undefined ? 'hsv' : 'rgb',
  );
  const [swatch, setSwatch] = useState(hex(initial.ambient_rgb ?? 15090240));
  function action(data: FormData): Action {
    return {
      main_power: main,
      ambient_power: ambient,
      transition_ms: number(data, 'transition_ms'),
      ...(main && {
        main_brightness: number(data, 'main_brightness'),
        main_night: night,
        ...(!night && { main_kelvin: number(data, 'main_kelvin') }),
      }),
      ...(ambient && {
        ambient_brightness: number(data, 'ambient_brightness'),
        ...(color === 'white'
          ? { ambient_kelvin: number(data, 'ambient_kelvin') }
          : color === 'hsv'
            ? { ambient_hue: number(data, 'ambient_hue'), ambient_saturation: number(data, 'ambient_saturation') }
            : { ambient_rgb: colorNumber(swatch) }),
      }),
    };
  }
  return (
    <form
      className="panel editor"
      onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        save({
          name: text(data, 'name'),
          icon: text(data, 'icon'),
          favorite: data.has('favorite'),
          action: action(data),
        });
      }}
    >
      <div className="section-head">
        <h2>{existing?.id ? 'עריכת פרופיל' : 'פרופיל חדש'}</h2>
        <button type="button" onClick={close}>
          סגירה
        </button>
      </div>
      <fieldset disabled={busy}>
        <div className="fields">
          <label>
            שם
            <input name="name" required maxLength={80} defaultValue={existing?.name} autoFocus />
          </label>
          <label>
            סמל
            <select name="icon" defaultValue={existing?.icon}>
              {Object.entries(icons).map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label className="check">
            <input name="favorite" type="checkbox" defaultChecked={existing?.favorite} />
            מועדף
          </label>
        </div>
        <div className="fields two">
          <MainLightFields main={main} setMain={setMain} initial={initial} night={night} setNight={setNight} />
          <AmbientLightFields
            ambient={ambient}
            setAmbient={setAmbient}
            initial={initial}
            color={color}
            setColor={setColor}
            swatch={swatch}
            setSwatch={setSwatch}
          />
        </div>
        <div className="footrow">
          <label>
            מעבר במילישניות
            <input
              name="transition_ms"
              type="number"
              min="0"
              max="10000"
              required
              defaultValue={initial.transition_ms ?? 0}
            />
          </label>
          <div
            className="profile-preview"
            aria-label="תצוגה מקדימה"
            style={{ backgroundColor: ambient && color === 'rgb' ? swatch : main || ambient ? '#efdbb0' : '#333' }}
          />
          <button
            type="button"
            disabled={!canPreview}
            onClick={event => {
              const form = event.currentTarget.form;
              if (form?.reportValidity()) preview(action(new FormData(form)));
            }}
          >
            הדגמה חיה לדקה
          </button>
          <button className="primary">שמירת הפרופיל</button>
        </div>
      </fieldset>
    </form>
  );
}

const local = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'medium' });
function localInput(value?: string | null) {
  const wall =
    value && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? local.format(new Date(value)).replace(' ', 'T') : (value ?? '');
  // datetime-local normalizes zero seconds and the form edits at second precision.
  return wall.replace(/\.\d+$/, '').replace(/(T\d{2}:\d{2}):00$/, '$1');
}
function scheduleChoice(rule?: Rule) {
  if (!rule) return 'off';
  if (rule.profile) return 'profile:' + rule.profile;
  const keys = Object.keys(rule.action ?? {}).filter(key => key !== 'transition_ms');
  for (const [key, pattern] of Object.entries(actions)) {
    if (
      keys.length === Object.keys(pattern).length &&
      keys.every(field => pattern[field as keyof Action] === rule.action?.[field as keyof Action])
    )
      return key;
  }
  if (keys.length === 1 && keys[0] === 'main_brightness') return 'main-level';
  if (keys.length === 1 && keys[0] === 'ambient_brightness') return 'ambient-level';
  if (keys.length === 1 && keys[0] === 'ambient_rgb') return 'ambient-color';
  return 'existing';
}

export function rulePayload({ name, kind, action, profile, time, end, at, days, enabled, paused_until }: Rule): Rule {
  return { name, kind, action, profile, time, end, at, days, enabled, paused_until };
}

export function ScheduleEditor({
  existing,
  profiles,
  busy,
  save,
  close,
}: {
  existing?: Schedule;
  profiles: Profile[];
  busy: boolean;
  save: (rule: Rule) => void;
  close: () => void;
}) {
  const [kind, setKind] = useState<Rule['kind'] | 'countdown'>(existing?.kind ?? 'weekly');
  const [choice, setChoice] = useState(scheduleChoice(existing));
  const [days, setDays] = useState(existing?.days ?? weekOrder);
  const initialAt = localInput(existing?.at);
  const initialPause = localInput(existing?.paused_until);
  const repeating = kind === 'weekly' || kind === 'range';
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const profile = choice.startsWith('profile:') ? choice.slice(8) : null;
    const at = text(form, 'at');
    const paused = text(form, 'paused_until');
    const action: Action | null = profile
      ? null
      : {
          ...(choice === 'existing' ? existing?.action : actions[choice]),
          transition_ms: number(form, 'transition_ms'),
          ...(choice === 'main-level' && { main_brightness: number(form, 'level') }),
          ...(choice === 'ambient-level' && { ambient_brightness: number(form, 'level') }),
          ...(choice === 'ambient-color' && { ambient_rgb: colorNumber(text(form, 'color')) }),
        };
    save({
      name: text(form, 'name'),
      kind: kind === 'countdown' ? 'once' : kind,
      action,
      profile,
      at:
        kind === 'countdown'
          ? new Date(Date.now() + number(form, 'minutes') * 60_000).toISOString()
          : kind === 'once'
            ? at === initialAt
              ? (existing?.at ?? null)
              : at || null
            : null,
      time: repeating ? text(form, 'time') : null,
      end: kind === 'range' ? text(form, 'end') : null,
      days: repeating ? weekOrder.filter(day => days.includes(day)) : [],
      enabled: form.has('enabled'),
      paused_until: paused === initialPause ? (existing?.paused_until ?? null) : paused || null,
    });
  }
  return (
    <form className="panel editor" onSubmit={submit}>
      <div className="section-head">
        <h2>{existing?.id ? 'עריכת תזמון' : 'תזמון חדש'}</h2>
        <button type="button" onClick={close}>
          סגירה
        </button>
      </div>
      <fieldset disabled={busy}>
        <div className="fields">
          <label>
            שם
            <input name="name" maxLength={80} required defaultValue={existing?.name} autoFocus />
          </label>
          <label>
            תדירות
            <select value={kind} onChange={e => setKind(e.target.value as typeof kind)}>
              <option value="weekly">שבועי</option>
              <option value="once">חד־פעמי</option>
              <option value="range">טווח שעות שבועי</option>
              <option value="countdown">ספירה לאחור</option>
            </select>
          </label>
          <label>
            פעולה
            <select value={choice} onChange={e => setChoice(e.target.value)}>
              {Object.entries(titles)
                .filter(([id]) => id !== 'existing' || scheduleChoice(existing) === id)
                .map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              {profiles.map(profile => (
                <option key={profile.id} value={'profile:' + profile.id}>
                  {profile.name}
                </option>
              ))}
            </select>
          </label>
          <label hidden={!choice.endsWith('-level')}>
            עוצמה
            <input
              type="number"
              name="level"
              min="1"
              max="100"
              defaultValue={existing?.action?.main_brightness ?? existing?.action?.ambient_brightness ?? 50}
            />
          </label>
          <label hidden={choice !== 'ambient-color'}>
            צבע
            <input type="color" name="color" defaultValue={hex(existing?.action?.ambient_rgb ?? 15108672)} />
          </label>
          <label>
            מעבר במילישניות
            <input
              type="number"
              name="transition_ms"
              min="0"
              max="10000"
              defaultValue={existing?.action?.transition_ms ?? 0}
              disabled={choice.startsWith('profile:')}
            />
          </label>
        </div>
        <div className="fields">
          <label hidden={kind !== 'once'}>
            תאריך ושעה
            <input name="at" type="datetime-local" step="1" required={kind === 'once'} defaultValue={initialAt} />
          </label>
          <label hidden={!repeating}>
            שעה
            <input name="time" type="time" required={repeating} defaultValue={existing?.time?.slice(0, 5) ?? '20:00'} />
          </label>
          <label hidden={kind !== 'range'}>
            סיום
            <input
              name="end"
              type="time"
              required={kind === 'range'}
              defaultValue={existing?.end?.slice(0, 5) ?? '22:00'}
            />
          </label>
          <label hidden={kind !== 'countdown'}>
            דקות
            <input name="minutes" type="number" min="1" max="1440" defaultValue={30} required={kind === 'countdown'} />
          </label>
          <label>
            מושהה עד
            <input name="paused_until" type="datetime-local" step="1" defaultValue={initialPause} />
          </label>
          <label className="check">
            <input name="enabled" type="checkbox" defaultChecked={existing?.enabled ?? true} />
            תזמון פעיל
          </label>
        </div>
        <fieldset hidden={!repeating}>
          <legend>ימי חזרה</legend>
          <WeekdayPicker
            chosen={day => days.includes(day)}
            toggle={day => setDays(days.includes(day) ? days.filter(value => value !== day) : [...days, day])}
          />
        </fieldset>
        <button className="primary">שמירת התזמון</button>
      </fieldset>
    </form>
  );
}

function MainLightFields({
  main,
  setMain,
  initial,
  night,
  setNight,
}: {
  main: boolean;
  setMain: Dispatch<SetStateAction<boolean>>;
  initial: Partial<
    Record<'main_power' | 'main_night' | 'ambient_power', boolean> &
      Record<
        | 'main_brightness'
        | 'main_kelvin'
        | 'ambient_brightness'
        | 'ambient_kelvin'
        | 'ambient_rgb'
        | 'ambient_hue'
        | 'ambient_saturation'
        | 'transition_ms',
        number
      >
  >;
  night: boolean;
  setNight: Dispatch<SetStateAction<boolean>>;
}) {
  return (
    <fieldset>
      <legend>ראשית</legend>
      <label className="check">
        <input type="checkbox" checked={main} onChange={e => setMain(e.target.checked)} />
        דולקת
      </label>
      <label>
        עוצמה
        <input
          name="main_brightness"
          type="number"
          min="1"
          max="100"
          required
          disabled={!main}
          defaultValue={initial.main_brightness ?? 50}
        />
      </label>
      <label>
        גוון בקלוין
        <input
          name="main_kelvin"
          type="number"
          min="2700"
          max="6500"
          required
          disabled={!main || night}
          defaultValue={initial.main_kelvin ?? 3800}
        />
      </label>
      <label className="check">
        <input type="checkbox" disabled={!main} checked={night} onChange={e => setNight(e.target.checked)} />
        מצב לילה
      </label>
    </fieldset>
  );
}

function AmbientLightFields({
  ambient,
  setAmbient,
  initial,
  color,
  setColor,
  swatch,
  setSwatch,
}: {
  ambient: boolean;
  setAmbient: Dispatch<SetStateAction<boolean>>;
  initial: Partial<
    Record<'main_power' | 'main_night' | 'ambient_power', boolean> &
      Record<
        | 'main_brightness'
        | 'main_kelvin'
        | 'ambient_brightness'
        | 'ambient_kelvin'
        | 'ambient_rgb'
        | 'ambient_hue'
        | 'ambient_saturation'
        | 'transition_ms',
        number
      >
  >;
  color: string;
  setColor: Dispatch<SetStateAction<string>>;
  swatch: string;
  setSwatch: Dispatch<SetStateAction<string>>;
}) {
  return (
    <fieldset>
      <legend>הילה</legend>
      <label className="check">
        <input type="checkbox" checked={ambient} onChange={e => setAmbient(e.target.checked)} />
        דולקת
      </label>
      <label>
        עוצמה
        <input
          name="ambient_brightness"
          type="number"
          min="1"
          max="100"
          required
          disabled={!ambient}
          defaultValue={initial.ambient_brightness ?? 35}
        />
      </label>
      <label>
        מצב צבע
        <select disabled={!ambient} value={color} onChange={e => setColor(e.target.value)}>
          <option value="rgb">RGB</option>
          <option value="white">לבן</option>
          <option value="hsv">גוון ורוויה</option>
        </select>
      </label>
      <label hidden={color !== 'rgb'}>
        צבע
        <input
          type="color"
          disabled={!ambient || color !== 'rgb'}
          value={swatch}
          onChange={e => setSwatch(e.target.value)}
        />
      </label>
      <label hidden={color !== 'white'}>
        גוון בקלוין
        <input
          name="ambient_kelvin"
          type="number"
          min="2700"
          max="6500"
          required
          disabled={!ambient || color !== 'white'}
          defaultValue={initial.ambient_kelvin ?? 4000}
        />
      </label>
      <div hidden={color !== 'hsv'}>
        <label>
          גוון
          <input
            name="ambient_hue"
            type="number"
            min="0"
            max="359"
            required
            disabled={!ambient || color !== 'hsv'}
            defaultValue={initial.ambient_hue ?? 30}
          />
        </label>
        <label>
          רוויה
          <input
            name="ambient_saturation"
            type="number"
            min="0"
            max="100"
            required
            disabled={!ambient || color !== 'hsv'}
            defaultValue={initial.ambient_saturation ?? 65}
          />
        </label>
      </div>
    </fieldset>
  );
}
