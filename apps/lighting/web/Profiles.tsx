import { StatusLine } from '../../../shared/ui/react/StatusLine.tsx';
import { useConfirmation } from '../../../shared/ui/react/useConfirmation.tsx';
import type { Action, Overview, Profile } from './contracts.ts';
import { ProfileEditor } from './Editors.tsx';

export const icon: Record<string, string> = { sun: '☀', moon: '☾', work: '◇', color: '◉' };

/** The page of the profiles, with the editor of the one that is open. */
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
  return (
    <section className="screen">
      <article className="panel">
        <div className="section-head">
          <h2 data-page-entry>פרופילים</h2>
          <button className="primary" disabled={editDisabled} onClick={() => edit(null)}>
            פרופיל חדש
          </button>
        </div>
        <form
          className="inline"
          onSubmit={async event => {
            event.preventDefault();
            const form = event.currentTarget;
            if (await mutate('/profiles/capture', 'POST', { name: new FormData(form).get('name') }, 'מצב התאורה נשמר'))
              form.reset();
          }}
        >
          <label>
            שמירת המצב הנוכחי
            <input name="name" placeholder="שם הפרופיל" required maxLength={80} />
          </label>
          <button disabled={liveDisabled || readonly}>שמור מצב</button>
        </form>
        <StatusLine>
          {data
            ? !data.profiles.length && (current ? 'אין פרופילים שמורים.' : 'לא ניתן לאמת את רשימת הפרופילים.')
            : loading}
        </StatusLine>
        <div className="rows">
          {data?.profiles.map(item => (
            <div className="row" key={item.id}>
              <button className="profile-button" disabled={liveDisabled} onClick={() => apply(item.id)}>
                {icon[item.icon]} <bdi>{item.name}</bdi>
              </button>
              <div className="row-actions">
                <button disabled={editDisabled} onClick={() => edit(item)}>
                  ערוך
                </button>
                <button
                  disabled={editDisabled}
                  onClick={() => edit({ ...item, id: '', name: item.name.slice(0, 69) + ' · עותק' })}
                >
                  שכפל
                </button>
                <button
                  disabled={editDisabled}
                  onClick={() =>
                    void mutate(
                      '/profiles/' + item.id,
                      'PATCH',
                      { name: item.name, icon: item.icon, action: item.action, favorite: !item.favorite },
                      'הפרופיל עודכן',
                    )
                  }
                >
                  {item.favorite ? 'הסר ממועדפים' : 'הוסף למועדפים'}
                </button>
                <button
                  disabled={editDisabled}
                  onClick={async () => {
                    if (await ask('למחוק את הפרופיל ״' + item.name + '״?'))
                      void mutate('/profiles/' + item.id, 'DELETE', undefined, 'הפרופיל נמחק');
                  }}
                >
                  מחק
                </button>
              </div>
            </div>
          ))}
        </div>
      </article>
      {profile !== undefined && (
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
      )}
      {confirmation}
    </section>
  );
}
