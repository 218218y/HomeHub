import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';

type Toolbar = {
  busy: boolean;
  refreshDisabled: boolean;
  transport?: 'paused' | 'playing' | undefined;
  sidebar: boolean;
};
export const initialReviewToolbar: Toolbar = { busy: false, refreshDisabled: false, sidebar: true };
type Choice = { id: string; name: string; checked: boolean; unavailable?: string | undefined };
type Room = { name: string; cameras: Choice[] };
type Hour = { start: number; label: string; availableAt?: number | undefined; event: boolean; selected: boolean };
type Actions = {
  camera: (id: string, checked: boolean) => void;
  seek: (at: number) => void;
  togglePlayback: () => void;
  refresh: () => void;
  toggleSidebar: () => void;
};

export function ReviewToolbar({ icons, state, actions }: { icons: string; state: Toolbar; actions?: Actions }) {
  const sidebarLabel = state.sidebar ? 'קפל סרגל בחירה' : 'פתח סרגל בחירה';
  return (
    <>
      <button
        type="button"
        className="button review-refresh"
        id="review-refresh"
        disabled={state.refreshDisabled}
        aria-busy={state.busy || undefined}
        onClick={actions?.refresh}
      >
        <svg aria-hidden="true">
          <use href={icons + '#refresh'} />
        </svg>
        <span>{state.busy ? 'מרענן הקלטות…' : 'רענן הקלטות'}</span>
      </button>
      <button
        type="button"
        className="button"
        id="review-transport"
        hidden={!state.transport}
        onClick={actions?.togglePlayback}
      >
        <svg aria-hidden="true">
          <use href={icons + (state.transport === 'paused' ? '#play' : '#pause')} />
        </svg>
        <span>{state.transport === 'paused' ? 'נגן הכול' : 'השהה הכול'}</span>
      </button>
      <button
        type="button"
        className="button review-sidebar-toggle"
        id="review-sidebar-toggle"
        aria-controls="review-navigation"
        aria-expanded={state.sidebar}
        title={sidebarLabel}
        onClick={actions?.toggleSidebar}
      >
        <svg aria-hidden="true">
          <use href={icons + '#review-sidebar'} />
        </svg>
        <span>{sidebarLabel}</span>
      </button>
    </>
  );
}

export function mountReviewControls(
  {
    picker,
    count,
    hours,
    toolbar,
    icons,
  }: {
    picker: HTMLElement;
    count: HTMLElement;
    hours: HTMLElement;
    toolbar: HTMLElement;
    icons: string;
  },
  actions: Actions,
) {
  const pickerRoot = createRoot(picker);
  const hourRoot = createRoot(hours);
  const toolbarRoot = createRoot(toolbar);
  return {
    showPicker(rooms: Room[], total: number) {
      pickerRoot.render(
        <>
          {createPortal(total ? total + ' נבחרו' : 'בחרו מצלמות', count)}
          {rooms.map(room => (
            <fieldset key={room.name}>
              <legend>{room.name || (rooms.length > 1 ? 'ללא חדר' : 'מצלמות זמינות')}</legend>
              {room.cameras.map(camera => (
                <label key={camera.id} title={camera.unavailable}>
                  <input
                    type="checkbox"
                    value={camera.id}
                    checked={camera.checked}
                    disabled={!camera.checked && !!camera.unavailable}
                    onChange={event => actions.camera(camera.id, event.currentTarget.checked)}
                  />
                  <span dir="auto">{camera.name}</span>
                </label>
              ))}
            </fieldset>
          ))}
        </>,
      );
    },
    showHours(items: Hour[]) {
      hourRoot.render(
        items.map(({ start, label, availableAt, event, selected }) => (
          <button
            key={start}
            type="button"
            disabled={availableAt === undefined}
            data-event={event ? '' : undefined}
            aria-pressed={selected}
            onClick={() => {
              if (availableAt !== undefined) actions.seek(availableAt);
            }}
          >
            {label}
          </button>
        )),
      );
    },
    showToolbar(state: Toolbar) {
      toolbarRoot.render(<ReviewToolbar icons={icons} state={state} actions={actions} />);
    },
  };
}
