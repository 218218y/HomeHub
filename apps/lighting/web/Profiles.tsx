import { StatusLine } from '../../../shared/ui/react/StatusLine.tsx';
import { useConfirmation } from '../../../shared/ui/react/useConfirmation.tsx';
import type { Action, Overview, Profile } from './contracts.ts';
import { Icon, profileIcon } from './icons.tsx';
import { Lamp } from './Lamp.tsx';
import { lightSummary } from './light.ts';
import { ProfileEditor } from './ProfileEditor.tsx';

/** A profile as the light that it gives. One press turns it on. */
export function ProfileButton({
  profile,
  active,
  disabled,
  apply,
}: {
  profile: Profile;
  active: boolean;
  disabled: boolean;
  apply: (id: string) => void;
}) {
  return (
    <button
      type="button"
      className="profile-button"
      disabled={disabled}
      aria-pressed={active}
      onClick={() => apply(profile.id)}
    >
      <Lamp light={profile.action} small />
      <span>
        <strong>
          <Icon name={profileIcon(profile.icon)} />
          <bdi>{profile.name}</bdi>
        </strong>
        <small>{lightSummary(profile.action)}</small>
      </span>
    </button>
  );
}

/** The page of the profiles. The editor of the one that is open takes its place. */
export function Profiles({
  data,
  loading,
  current,
  liveDisabled,
  readonly,
  editDisabled,
  profile,
  edit,
  apply,
  mutate,
  close,
  save,
  preview,
}: {
  data: Overview | undefined;
  loading: string;
  current: boolean;
  liveDisabled: boolean;
  readonly: boolean;
  editDisabled: boolean;
  profile: Profile | null | undefined;
  edit: (profile: Profile | null) => void;
  apply: (id: string) => void;
  mutate: (path: string, method: string, body: unknown, feedback: string) => Promise<unknown>;
  close: () => void;
  save: (body: Omit<Profile, 'id'>) => void;
  preview: (action: Action) => void;
}) {
  const { ask, confirmation } = useConfirmation();
  if (profile !== undefined)
    return (
      <ProfileEditor
        key={profile?.id ?? 'new'}
        existing={profile ?? undefined}
        state={data?.state ?? {}}
        busy={editDisabled}
        canPreview={!liveDisabled && !readonly}
        close={close}
        save={save}
        preview={preview}
      />
    );
  return (
    <section className="screen">
      <header className="screen-head">
        <div>
          <h2 data-page-entry>פרופילים</h2>
          <p>שילוב שמור של שני האורות. לחיצה על פרופיל מפעילה אותו.</p>
        </div>
        <button className="primary" disabled={editDisabled} onClick={() => edit(null)}>
          <Icon name="add" />
          פרופיל חדש
        </button>
      </header>
      <form
        className="panel capture"
        onSubmit={async event => {
          event.preventDefault();
          const form = event.currentTarget;
          if (await mutate('/profiles/capture', 'POST', { name: new FormData(form).get('name') }, 'מצב התאורה נשמר'))
            form.reset();
        }}
      >
        <Lamp light={data?.state ?? {}} small />
        <label>
          שמירת המצב הנוכחי
          <input name="name" placeholder="שם הפרופיל" required maxLength={80} />
        </label>
        <button disabled={liveDisabled || readonly}>שמור מצב</button>
      </form>
      <StatusLine className="empty">
        {data
          ? !data.profiles.length && (current ? 'אין פרופילים שמורים.' : 'לא ניתן לאמת את רשימת הפרופילים.')
          : loading}
      </StatusLine>
      <div className="profile-grid">
        {data?.profiles.map(item => (
          <article className="profile-card" key={item.id} aria-label={item.name}>
            <ProfileButton
              profile={item}
              active={data.active_profile === item.id}
              disabled={liveDisabled}
              apply={apply}
            />
            <div className="card-actions">
              <button
                className="key"
                disabled={editDisabled}
                aria-pressed={item.favorite}
                aria-label={item.favorite ? 'הסר ממועדפים' : 'הוסף למועדפים'}
                title={item.favorite ? 'הסר ממועדפים' : 'הוסף למועדפים'}
                onClick={() =>
                  void mutate(
                    '/profiles/' + item.id,
                    'PATCH',
                    { name: item.name, icon: item.icon, action: item.action, favorite: !item.favorite },
                    'הפרופיל עודכן',
                  )
                }
              >
                <Icon name="star" />
              </button>
              <CardActions
                disabled={editDisabled}
                edit={() => edit(item)}
                copy={() => edit({ ...item, id: '', name: item.name.slice(0, 69) + ' · עותק' })}
                remove={async () => {
                  if (await ask('למחוק את הפרופיל ״' + item.name + '״?'))
                    void mutate('/profiles/' + item.id, 'DELETE', undefined, 'הפרופיל נמחק');
                }}
              />
            </div>
          </article>
        ))}
      </div>
      {confirmation}
    </section>
  );
}

/** What can be done with a saved profile or schedule. */
export function CardActions({
  disabled,
  edit,
  copy,
  remove,
}: {
  disabled: boolean;
  edit: () => void;
  copy: () => void;
  remove: () => void;
}) {
  return (
    <>
      <button className="key" disabled={disabled} aria-label="ערוך" title="ערוך" onClick={edit}>
        <Icon name="edit" />
      </button>
      <button className="key" disabled={disabled} aria-label="שכפל" title="שכפל" onClick={copy}>
        <Icon name="copy" />
      </button>
      <button className="key danger" disabled={disabled} aria-label="מחק" title="מחק" onClick={remove}>
        <Icon name="remove" />
      </button>
    </>
  );
}
