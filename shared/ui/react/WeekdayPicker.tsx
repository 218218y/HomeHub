import { weekOrder, weekdayNames } from './week.ts';
import './weekday-picker.css';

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
