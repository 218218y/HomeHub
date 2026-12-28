// What the screens of the device applications have in common, with the look of it in device-screens.css.
import type { ReactNode } from 'react';
import { weekOrder, weekdayNames } from './week.ts';
import './device-screens.css';

/** The signs that more than one application draws. An application adds its own beside them. */
export const commonSigns = {
  schedules: 'M12 7v5l3 2M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18',
  settings: 'M4 6h16M4 12h16M4 18h16M8 4v4m8 2v4m-6 2v4',
  power: 'M12 3v8M6.3 6.8a8 8 0 1 0 11.4 0',
  star: 'm12 3.5 2.6 5.4 5.9.8-4.3 4.1 1 5.9-5.2-2.8-5.2 2.8 1-5.9L3.5 9.7l5.9-.8z',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  remove: 'M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13M10 11v5m4-5v5',
  add: 'M12 5v14M5 12h14',
  back: 'm9 5 7 7-7 7',
};

export const Sign = ({ path }: { path: string }) => (
  <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
    <path d={path} />
  </svg>
);

/** One subject of the settings screen. */
export const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="panel setting" aria-label={title}>
    <h3>{title}</h3>
    {children}
  </section>
);

/** The top of an editor, which takes the place of the screen that it was opened from. */
export const EditorHead = ({ title, close }: { title: string; close: () => void }) => (
  <header className="screen-head">
    <h2 data-page-entry>{title}</h2>
    <button type="button" onClick={close}>
      <Sign path={commonSigns.back} />
      סגירה
    </button>
  </header>
);

/** What can be done with a saved item. An item that cannot be edited or copied goes without these keys. */
export function CardActions({
  disabled,
  edit,
  copy,
  remove,
}: {
  disabled: boolean;
  edit?: (() => void) | undefined;
  copy?: (() => void) | undefined;
  remove: () => void;
}) {
  return (
    <>
      {edit && (
        <button className="key" disabled={disabled} aria-label="ערוך" title="ערוך" onClick={edit}>
          <Sign path={commonSigns.edit} />
        </button>
      )}
      {copy && (
        <button className="key" disabled={disabled} aria-label="שכפל" title="שכפל" onClick={copy}>
          <Sign path={commonSigns.copy} />
        </button>
      )}
      <button className="key danger" disabled={disabled} aria-label="מחק" title="מחק" onClick={remove}>
        <Sign path={commonSigns.remove} />
      </button>
    </>
  );
}

/** The week in one short row, with the days on which a schedule runs. */
export const DayMarks = ({ days }: { days: readonly number[] }) => (
  <span className="day-marks" role="img" aria-label={days.map(day => weekdayNames[day]).join(' ')}>
    {weekOrder.map(day => (
      <i key={day} data-on={days.includes(day)}>
        {weekdayNames[day]![0]}
      </i>
    ))}
  </span>
);
