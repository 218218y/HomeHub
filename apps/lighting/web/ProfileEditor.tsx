import { useState } from 'react';
import type { Action, LampState, Profile } from './contracts.ts';
import { Icon, profileIcon, profileIcons, type IconName } from './icons.tsx';
import { Lamp } from './Lamp.tsx';
import { changedLight, haloKind, profileAction, usualLight } from './light.ts';
import { HaloFields, LightCard, MainFields } from './LightFields.tsx';

const kinds = { rgb: 1, white: 2, tone: 3 } as const;

/** The light from which the editor starts: complete, and with one kind of halo colour. */
function startingLight(from: LampState): LampState {
  const kind = haloKind(from);
  return {
    ...usualLight,
    ...from,
    main_power: from.main_power !== false,
    ambient_power: from.ambient_power === true,
    main_night: from.main_night ?? false,
    ambient_mode: kinds[kind],
  };
}

export function EditorHead({ title, close }: { title: string; close: () => void }) {
  return (
    <header className="screen-head">
      <h2 data-page-entry>{title}</h2>
      <button type="button" onClick={close}>
        <Icon name="back" />
        סגירה
      </button>
    </header>
  );
}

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
  const [light, setLight] = useState(() => startingLight(existing?.action ?? state));
  const [icon, setIcon] = useState<IconName>(profileIcon(existing?.icon ?? 'sun'));
  const [transition, setTransition] = useState(existing?.action.transition_ms ?? 0);
  const change = (action: Action) => setLight(previous => changedLight(previous, action));
  const edit = { change, commit: change, cancel: () => undefined };
  const lights = [
    ['main', 'תאורה ראשית', 'main_power', MainFields],
    ['halo', 'הילה אחורית', 'ambient_power', HaloFields],
  ] as const;
  return (
    <form
      className="screen"
      onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        save({
          name: String(data.get('name')),
          icon,
          favorite: data.has('favorite'),
          action: profileAction(light, transition),
        });
      }}
    >
      <EditorHead title={existing?.id ? 'עריכת פרופיל' : 'פרופיל חדש'} close={close} />
      <fieldset className="editor" disabled={busy}>
        <div className="panel profile-main">
          <Lamp light={light} />
          <label>
            שם
            <input name="name" required maxLength={80} defaultValue={existing?.name} autoFocus={!existing?.id} />
          </label>
          <div className="choice" role="group" aria-label="סמל">
            {Object.entries(profileIcons).map(([id, name]) => (
              <button
                type="button"
                key={id}
                aria-label={name}
                title={name}
                aria-pressed={icon === id}
                onClick={() => setIcon(profileIcon(id))}
              >
                <Icon name={profileIcon(id)} />
              </button>
            ))}
          </div>
          <label className="check">
            <input name="favorite" type="checkbox" defaultChecked={existing?.favorite} />
            הצגה במסך השליטה
          </label>
          <label>
            מעבר הדרגתי בשניות
            <input
              type="number"
              min="0"
              max="10"
              step="any"
              required
              value={transition / 1000}
              onChange={event => setTransition(Math.round(event.target.valueAsNumber * 1000) || 0)}
            />
          </label>
        </div>
        <div className="lights">
          {lights.map(([kind, title, power, Fields]) => (
            <LightCard
              key={kind}
              kind={kind}
              title={title}
              light={light}
              on={light[power]}
              disabled={busy}
              toggle={() => change({ [power]: !light[power] })}
            >
              <Fields light={light} disabled={busy || !light[power]} {...edit} />
            </LightCard>
          ))}
        </div>
        <footer className="editor-foot">
          <button
            type="button"
            disabled={!canPreview}
            onClick={event => {
              if (event.currentTarget.form?.reportValidity()) preview(profileAction(light, transition));
            }}
          >
            הדגמה חיה לדקה
          </button>
          <button className="primary">שמירת הפרופיל</button>
        </footer>
      </fieldset>
    </form>
  );
}
