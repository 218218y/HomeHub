import { useState, type FormEvent } from 'react';
import { Plus, Zap } from 'lucide-react';
import { mount, type Action, type Device, type Group, type Overview } from './api';
import { viewOnlyPage } from '../../../shared/ui/react/device-client';
import { Modal } from './Controls';
import { ActionFields } from './Schedules';

/** The page of the saved scenes. */
export function Groups({
  data,
  loaded,
  connected,
  connectionFailed,
  pending,
  execute,
  edit,
  remove,
}: {
  data: Overview;
  loaded: boolean;
  connected: boolean;
  connectionFailed: boolean;
  pending: string[];
  execute: (actions: Record<string, Action>, group: Group) => Promise<void>;
  edit: (group: Partial<Group>) => void;
  remove: (group: Group) => void;
}) {
  return (
    <section className="interior">
      <div className="section-heading">
        <div>
          <h1 data-page-entry>תרחישים</h1>
          <p>פקודות שמורות למספר מזגנים בלחיצה.</p>
        </div>
        {!mount && (
          <button className="primary" disabled={!data.devices.length} onClick={() => edit({})}>
            <Plus size={18} />
            תרחיש חדש
          </button>
        )}
      </div>
      {!data.groups.length && (
        <div className="empty">
          <Zap size={30} />
          <strong>
            {loaded ? 'אין עדיין תרחישים שמורים' : connectionFailed ? 'לא ניתן לקרוא את התרחישים' : 'טוען תרחישים…'}
          </strong>
        </div>
      )}
      <div className="device-grid">
        {data.groups.map(group => (
          <article className="plain-card" key={group.id}>
            <h2>{group.name}</h2>
            <p>{Object.keys(group.actions).length} מזגנים</p>
            <div className="row-actions">
              <button
                className="primary"
                disabled={viewOnlyPage() || !connected || Object.keys(group.actions).some(id => pending.includes(id))}
                onClick={() => void execute(group.actions, group)}
              >
                הפעלת תרחיש
              </button>
              {!mount && (
                <>
                  <button className="secondary" onClick={() => edit(group)}>
                    עריכה
                  </button>
                  <button className="secondary" onClick={() => remove(group)}>
                    מחיקה
                  </button>
                </>
              )}
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}

export function GroupEditor({
  devices,
  initial,
  save,
  close,
}: {
  devices: Device[];
  initial: Partial<Group>;
  save: (group: Omit<Group, 'id'>) => Promise<void>;
  close: () => void;
}) {
  const [name, setName] = useState(initial.name || '');
  const [actions, setActions] = useState<Record<string, Action>>(initial.actions || {});
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault();
    setWorking(true);
    setError('');
    try {
      await save({ name, actions });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'השמירה נכשלה');
    } finally {
      setWorking(false);
    }
  }
  return (
    <Modal title={initial.id ? 'עריכת תרחיש' : 'תרחיש חדש'} close={close}>
      <form className="editor" onSubmit={submit}>
        <label>
          שם התרחיש
          <input required maxLength={80} value={name} onChange={e => setName(e.target.value)} />
        </label>
        {devices.map(d => {
          const action = actions[d.id];
          return (
            <fieldset key={d.id}>
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={Boolean(action)}
                  onChange={e => {
                    const updated = { ...actions };
                    if (e.target.checked) updated[d.id] = { power: 1 };
                    else delete updated[d.id];
                    setActions(updated);
                  }}
                />
                {d.name}
              </label>
              {action && (
                <ActionFields
                  action={action}
                  set={next => setActions({ ...actions, [d.id]: next })}
                  allowed={d.capabilities}
                />
              )}
            </fieldset>
          );
        })}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button className="primary" disabled={working || !Object.keys(actions).length}>
          שמירת תרחיש
        </button>
      </form>
    </Modal>
  );
}
