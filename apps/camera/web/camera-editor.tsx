import { type FormEvent, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

type Draft = { id: string; alias: string; room: string; name: string; rooms: string[] };
type Edit = { draft: Draft; status: string; revision: number };
type Fields = { alias: string; room: string };

function Editor({
  dialog,
  edit,
  busy,
  submit,
  close,
}: {
  dialog: RefObject<HTMLDialogElement | null>;
  edit?: Edit | undefined;
  busy: boolean;
  submit: (fields: Fields) => void;
  close: () => void;
}) {
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    submit({ alias: String(fields.get('alias') ?? '').trim(), room: String(fields.get('room') ?? '').trim() });
  }
  return (
    <dialog
      ref={dialog}
      className="camera-edit"
      id="camera-edit"
      aria-labelledby="edit-camera-heading"
      onCancel={event => {
        event.preventDefault();
        close();
      }}
    >
      {edit && (
        <form key={edit.revision} id="camera-edit-form" onSubmit={save}>
          <h2 id="edit-camera-heading">שם וחדר</h2>
          <label>
            שם המצלמה
            <input
              id="camera-alias"
              name="alias"
              maxLength={80}
              dir="auto"
              defaultValue={edit.draft.alias}
              placeholder={edit.draft.name}
            />
          </label>
          <label>
            חדר
            <input
              id="camera-room"
              name="room"
              maxLength={80}
              dir="auto"
              list="camera-rooms"
              placeholder="למשל סלון"
              defaultValue={edit.draft.room}
            />
          </label>
          <datalist id="camera-rooms">
            {edit.draft.rooms.map(room => (
              <option key={room} value={room} />
            ))}
          </datalist>
          <p id="camera-edit-status" role="status">
            {edit.status}
          </p>
          <div className="camera-edit-actions">
            <button className="button primary" type="submit" disabled={busy}>
              שמירה
            </button>
            <button className="button" id="cancel-camera-edit" type="button" onClick={close}>
              ביטול
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}

export function mountCameraEditor(
  element: HTMLElement,
  save: (id: string, fields: Fields & { expected: Fields }) => Promise<string | undefined>,
) {
  const root = createRoot(element);
  const dialog = { current: null as HTMLDialogElement | null };
  let current: Edit | undefined;
  let revision = 0;
  let busy = false;
  const render = () =>
    root.render(<Editor dialog={dialog} edit={current} busy={busy} submit={submit} close={() => close()} />);
  function close(id?: string) {
    if (!current || (id !== undefined && id !== current.draft.id)) return;
    current = undefined;
    dialog.current?.close();
    render();
  }
  async function submit(fields: Fields) {
    const edit = current;
    if (!edit || busy) return;
    busy = true;
    edit.status = '';
    render();
    try {
      const error = await save(edit.draft.id, {
        ...fields,
        expected: { alias: edit.draft.alias, room: edit.draft.room },
      });
      if (current !== edit) return;
      if (error) edit.status = error;
      else close();
    } finally {
      busy = false;
      render();
    }
  }
  return {
    open(draft: Draft) {
      current = { draft, status: '', revision: ++revision };
      flushSync(render);
      if (!dialog.current?.open) dialog.current?.showModal();
    },
    close,
  };
}
