import './weekday-picker.css';

/** Every schedule numbers its days from Monday, and every screen shows the week from Sunday. */
export const weekOrder = [6, 0, 1, 2, 3, 4, 5];
export const weekdayNames = ['ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'ש׳', 'א׳'];

/** The days on which a schedule repeats. Give a label when no surrounding group names the choice. */
export function WeekdayPicker({
  chosen,
  toggle,
  label,
  names = weekdayNames,
  disabled,
  buttonClass,
}: {
  chosen: (day: number) => boolean;
  toggle: (day: number) => void;
  label?: string;
  names?: readonly string[];
  disabled?: boolean;
  buttonClass?: string;
}) {
  return (
    <div className="weekday-picker" role={label && 'group'} aria-label={label}>
      {weekOrder.map(day => (
        <button
          key={day}
          type="button"
          className={buttonClass}
          aria-pressed={chosen(day)}
          disabled={disabled}
          onClick={() => toggle(day)}
        >
          {names[day]}
        </button>
      ))}
    </div>
  );
}
