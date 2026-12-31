// The saved angles of a motor camera: a button on the picture, and a small window with a picture of each angle. A
// press moves the camera there.
import { useEffect, useState } from 'react';
import { Icon } from '../../../shared/ui/react/Icon.tsx';
import { angleLimit, nameLimit, near, type Angle, type SavedAngle } from '../angle-rules.mts';
import { margin, usePopoverMenu } from './popover-menu.tsx';

export type { Angle, SavedAngle };
export type AnglesView = {
  /** Before it was read there is none. */
  list: SavedAngle[] | undefined;
  /** Where the camera looks, once it said so. */
  here: Angle | undefined;
  /** The angle that the camera turns to now. */
  going: string | undefined;
  busy: boolean;
  status: string;
};
export type AngleActions = {
  open: () => void;
  go: (angle: SavedAngle) => void;
  add: (name: string) => Promise<boolean>;
  rename: (id: string, name: string) => Promise<boolean>;
  remove: (id: string) => Promise<boolean>;
  retake: (id: string) => Promise<boolean>;
  /** The address of the picture of an angle. */
  picture: (angle: SavedAngle) => string;
};

/** The least height that is worth a window. A lower one covers the picture instead. */
const leastHeight = 180;
/**
 * Outside the picture that the angles belong to, so that the movement is seen: under it, at its sides or above it.
 * A picture that fills the window leaves no such place, and there the window is a small one beside the arrows.
 */
function besideAngles(button: DOMRect, menu: { width: number; height: number }, picture: DOMRect) {
  const gap = margin / 2;
  const below = innerHeight - margin - picture.bottom - gap,
    above = picture.top - gap - margin;
  const left = picture.right - menu.width;
  const under = { left, top: picture.bottom + gap };
  if (menu.height <= below) return under;
  const side = { top: picture.bottom - menu.height };
  if (picture.left - gap - margin >= menu.width) return { ...side, left: picture.left - gap - menu.width };
  if (innerWidth - margin - picture.right - gap >= menu.width) return { ...side, left: picture.right + gap };
  if (menu.height <= above) return { left, top: picture.top - gap - menu.height };
  if (below >= Math.max(above, leastHeight)) return { ...under, maxHeight: below };
  if (above >= leastHeight) return { left, top: margin, maxHeight: above };
  return { left: button.right - menu.width, top: button.top - menu.height - gap, over: true };
}

/** The saved angle that the camera stands at. */
function standing(list: SavedAngle[], here: Angle | undefined) {
  if (!here) return;
  const away = (angle: Angle) => Math.hypot(angle.angle - here.angle, (angle.elevation - here.elevation) / 2);
  return list.filter(angle => near(angle, here)).sort((a, b) => away(a) - away(b))[0]?.id;
}

function nameProblem(name: string, others: SavedAngle[]) {
  if (!name) return 'הזינו שם';
  if (new TextEncoder().encode(name).length > nameLimit) return 'השם ארוך מדי';
  return others.some(angle => angle.name === name) ? 'השם כבר בשימוש' : '';
}

export function CameraAngles({
  view,
  camera,
  disabled,
  actions,
}: {
  view: AnglesView;
  camera: string;
  disabled: boolean;
  actions: AngleActions;
}) {
  const { id, trigger, menu, expanded } = usePopoverMenu(besideAngles, !disabled);
  const [editing, edit] = useState(false);
  const [adding, add] = useState(false);
  const { list, here, going, busy, status } = view;
  const current = list && !going ? standing(list, here) : undefined;
  const { open } = actions;
  useEffect(() => {
    if (expanded) open();
    else {
      edit(false);
      add(false);
    }
  }, [expanded, open]);
  return (
    <div className="angles-corner tile-controls" data-no-reorder="">
      <button
        ref={trigger}
        type="button"
        className="angles-button"
        data-action="angles"
        title="זוויות שמורות"
        aria-label={`זוויות שמורות – ${camera}`}
        aria-expanded={expanded}
        aria-controls={id}
        popoverTarget={id}
        disabled={disabled}
      >
        <Icon name="angles" />
      </button>
      <div ref={menu} id={id} className="angles-window" popover="auto" role="group" aria-label="זוויות שמורות">
        <header>
          <strong>זוויות שמורות</strong>
          <button
            type="button"
            className="angles-edit"
            aria-pressed={editing}
            aria-label={editing ? 'סיום עריכה' : 'עריכת הזוויות'}
            title={editing ? 'סיום עריכה' : 'עריכת הזוויות'}
            hidden={!list?.length}
            onClick={() => edit(!editing)}
          >
            {editing ? 'סיום' : <Icon name="edit" />}
          </button>
        </header>
        {!list && !status && <p className="angles-note">קורא את הזוויות…</p>}
        {list && !list.length && !adding && (
          <p className="angles-note">עדיין אין זוויות. כוונו את המצלמה בחצים ושמרו את המקום.</p>
        )}
        {list && list.length > 0 && (
          <ul>
            {list.map(angle => (
              <li key={angle.id}>
                <button
                  type="button"
                  className="angle-target"
                  aria-pressed={angle.id === current}
                  data-going={angle.id === going || undefined}
                  onClick={() => actions.go(angle)}
                >
                  {angle.picture ? <img src={actions.picture(angle)} alt="" /> : <Icon name="camera" />}
                  <bdi>{angle.name}</bdi>
                </button>
                {editing && (
                  <AngleEditor
                    key={angle.name}
                    angle={angle}
                    others={list.filter(item => item !== angle)}
                    here={angle.id === current}
                    busy={busy}
                    actions={actions}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
        {adding ? (
          <NameForm
            initial=""
            label="שם הזווית החדשה"
            others={list ?? []}
            busy={busy || Boolean(going)}
            save={async name => {
              if (await actions.add(name)) add(false);
            }}
            cancel={() => add(false)}
          />
        ) : (
          <button
            type="button"
            className="angles-add"
            disabled={!list || busy || list.length >= angleLimit}
            onClick={() => add(true)}
          >
            <Icon name="plus" />
            שמירת הזווית הנוכחית
          </button>
        )}
        <p className="angles-status" role="status">
          {status || (going && 'עובר לזווית…') || (busy && 'שומר…')}
        </p>
      </div>
    </div>
  );
}

function AngleEditor({
  angle,
  others,
  here,
  busy,
  actions,
}: {
  angle: SavedAngle;
  others: SavedAngle[];
  here: boolean;
  busy: boolean;
  actions: AngleActions;
}) {
  const [step, go] = useState<'rename' | 'remove'>();
  const { id, name } = angle;
  if (step === 'rename')
    return (
      <NameForm
        initial={name}
        label={'שם חדש לזווית ' + name}
        others={others}
        busy={busy}
        save={async value => {
          if (await actions.rename(id, value)) go(undefined);
        }}
        cancel={() => go(undefined)}
      />
    );
  if (step === 'remove')
    return (
      <div className="angle-tools" role="group" aria-label={'מחיקת הזווית ' + name}>
        <button type="button" className="danger" disabled={busy} onClick={() => void actions.remove(id)}>
          מחיקה
        </button>
        <button type="button" onClick={() => go(undefined)}>
          השארה
        </button>
      </div>
    );
  const tools = [
    { icon: 'edit', label: 'שינוי השם', press: () => go('rename') },
    { icon: 'camera', label: 'צילום תמונה חדשה', press: () => void actions.retake(id), away: !here },
    { icon: 'trash', label: 'מחיקה', press: () => go('remove') },
  ];
  return (
    <div className="angle-tools" role="group" aria-label={'עריכת הזווית ' + name}>
      {tools.map(({ icon, label, press, away }) => (
        <button
          key={icon}
          type="button"
          aria-label={`${label} – ${name}`}
          title={away ? label + ' · כשהמצלמה עומדת בזווית' : label}
          disabled={busy || away}
          onClick={press}
        >
          <Icon name={icon} />
        </button>
      ))}
    </div>
  );
}

function NameForm({
  initial,
  label,
  others,
  busy,
  save,
  cancel,
}: {
  initial: string;
  label: string;
  others: SavedAngle[];
  busy: boolean;
  save: (name: string) => Promise<void>;
  cancel: () => void;
}) {
  const [text, write] = useState(initial);
  const name = text.trim();
  const problem = nameProblem(name, others);
  return (
    <form
      className="angle-name"
      onSubmit={event => {
        event.preventDefault();
        if (busy || problem) return;
        if (name === initial) cancel();
        else void save(name);
      }}
    >
      <input
        autoFocus
        aria-label={label}
        placeholder="שם הזווית"
        dir="auto"
        value={text}
        maxLength={nameLimit}
        disabled={busy}
        onChange={event => write(event.currentTarget.value)}
      />
      <div className="angle-tools">
        <button type="submit" className="primary" disabled={busy || Boolean(problem)}>
          שמירה
        </button>
        <button type="button" disabled={busy} onClick={cancel}>
          ביטול
        </button>
      </div>
      {name && problem && <small role="alert">{problem}</small>}
    </form>
  );
}
