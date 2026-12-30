// The control page: the lamp as it shines now, its favourite profiles and its two lights.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Action, LampState } from './contracts.ts';
import { Icon, type IconName } from './icons.tsx';
import { Lamp } from './Lamp.tsx';
import { actions, changedLight, lightSummary } from './light.ts';
import { HaloFields, LightCard, MainFields } from './LightFields.tsx';

/**
 * The light on the screen: what the lamp reports, with the value that is being chosen in it. A chosen value stays
 * in sight until its command ends, so that nothing jumps back on the way.
 */
function useChosenLight({
  state,
  disabled,
  pending,
  apply,
}: {
  state: LampState;
  disabled: boolean;
  pending: boolean;
  apply: (action: Action) => void;
}) {
  const [draft, setDraft] = useState<Action>({});
  const held = useRef(false);
  useEffect(() => {
    if (pending) return;
    if (disabled) held.current = false;
    if (!held.current) setDraft({});
  }, [disabled, pending]);
  return {
    light: changedLight(state, draft),
    edit: {
      change(action: Action) {
        held.current = true;
        setDraft(action);
      },
      commit(action: Action) {
        held.current = false;
        setDraft(action);
        apply(action);
      },
      cancel() {
        held.current = false;
        setDraft({});
      },
    },
  };
}

const modes: [keyof typeof actions, string, IconName][] = [
  ['on', 'הדלקת הכול', 'both'],
  ['main', 'ראשית בלבד', 'main'],
  ['ambient', 'הילה בלבד', 'halo'],
  ['off', 'כיבוי הכול', 'power'],
];

const transitionKey = 'lighting.transition-ms.v1';
function savedTransition() {
  try {
    const value = localStorage.getItem(transitionKey);
    return value === '500' || value === '1000' || value === '2500' ? Number(value) : 0;
  } catch {
    return 0;
  }
}

export function Control({
  name,
  profile,
  state,
  disabled,
  pending,
  apply,
  favorites,
  next,
}: {
  name: string;
  profile: string | undefined;
  state: LampState;
  disabled: boolean;
  pending: boolean;
  apply: (action: Action) => void;
  favorites: ReactNode;
  next: string | undefined;
}) {
  const [transition, setTransition] = useState(savedTransition);
  const [temporary, setTemporary] = useState(false);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== transitionKey && event.key !== null) return;
      setTransition(savedTransition());
      setTemporary(false);
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  function chooseTransition(value: string) {
    setTransition(Number(value));
    try {
      localStorage.setItem(transitionKey, value);
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function')
        window.dispatchEvent(new Event('homehub:preferences-changed'));
      setTemporary(false);
    } catch {
      setTemporary(true);
    }
  }
  const write = (action: Action) => apply({ ...action, transition_ms: transition });
  const { light, edit } = useChosenLight({ state, disabled, pending, apply: write });
  const shines = (action: Action) =>
    state.main_power === action.main_power && state.ambient_power === action.ambient_power;
  return (
    <section className="control">
      <section className="stage" aria-label="מצב המנורה">
        <header>
          <h2 dir="auto" data-page-entry>
            {name}
          </h2>
          <p>{[lightSummary(light), profile].filter(Boolean).join(' · ')}</p>
        </header>
        <Lamp light={light} room />
        <div className="modes" role="group" aria-label="מצבי תאורה">
          {modes.map(([key, label, icon]) => (
            <button
              type="button"
              key={key}
              disabled={disabled}
              aria-pressed={shines(actions[key]!)}
              onClick={() => write(actions[key]!)}
            >
              <Icon name={icon} />
              {label}
            </button>
          ))}
        </div>
      </section>
      {favorites}
      <div className="lights">
        <LightCard
          title="תאורה ראשית"
          kind="main"
          light={light}
          on={state.main_power}
          disabled={disabled}
          toggle={() => write({ main_power: !state.main_power })}
        >
          <MainFields light={light} disabled={disabled || !state.main_power} {...edit} />
        </LightCard>
        <LightCard
          title="הילה אחורית"
          kind="halo"
          light={light}
          on={state.ambient_power}
          disabled={disabled}
          toggle={() => write({ ambient_power: !state.ambient_power })}
        >
          <HaloFields light={light} disabled={disabled || !state.ambient_power} {...edit} />
        </LightCard>
      </div>
      <footer className="control-foot">
        <label>
          מעבר בין מצבים
          <select value={transition} onChange={event => chooseTransition(event.target.value)}>
            <option value={0}>מיידי</option>
            <option value={500}>חצי שנייה</option>
            <option value={1000}>שנייה</option>
            <option value={2500}>2.5 שניות</option>
          </select>
        </label>
        {temporary && <small role="status">משך המעבר נשמר למסך הנוכחי בלבד. בדקו הרשאות אחסון בדפדפן.</small>}
        {next && (
          <p>
            <Icon name="schedules" />
            התזמון הבא · {next}
          </p>
        )}
      </footer>
    </section>
  );
}
