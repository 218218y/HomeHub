import type { CSSProperties } from 'react';
import { weekOrder, weekdayNames } from '../../../shared/ui/react/week.ts';
import { houseTime, inLines, partsOf, type Draft } from './schedule-plan.ts';

export type WeekItem = Draft & {
  key: string;
  name: string;
  /** The place of the device among the devices, which keeps its colour (style.css). */
  tone: number;
  enabled: boolean;
  /** The one that is being edited. */
  chosen?: boolean;
  open?: (() => void) | undefined;
};

const percent = (part: number) => part * 100 + '%';

/** The week in one picture: a row for each day, midnight to midnight, and a bar wherever a device works. */
export function ScheduleWeek({ items, label }: { items: readonly WeekItem[]; label: string }) {
  const now = houseTime();
  return (
    <div className="week" role="group" aria-label={label}>
      <div className="week-hours" aria-hidden="true">
        {[0, 6, 12, 18, 24].map(hour => (
          <span key={hour} style={{ left: percent(hour / 24) }}>
            {String(hour).padStart(2, '0')}
          </span>
        ))}
      </div>
      {weekOrder.map(day => {
        const { placed, lines } = inLines(items.flatMap(item => partsOf(item, day).map(part => ({ ...part, item }))));
        const today = day === now.day;
        return (
          <div className="week-day" key={day} data-today={today}>
            <strong>{weekdayNames[day]}</strong>
            <div className="week-track" style={{ '--lines': lines } as CSSProperties}>
              {placed.map(({ item, from, to, line }) => (
                <WeekBar key={item.key + '/' + from} item={item} day={day} from={from} to={to} line={line} />
              ))}
              {today && <i className="week-now" style={{ left: percent(now.passed) }} />}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function WeekBar({
  item,
  day,
  from,
  to,
  line,
}: {
  item: WeekItem;
  day: number;
  from: number;
  to: number;
  line: number;
}) {
  const hours = `${item.start}–${item.end}`;
  const bar = {
    className: 'week-bar',
    'data-tone': item.tone,
    'data-enabled': item.enabled,
    'data-chosen': item.chosen,
    'data-side': from > 0.6 ? 'end' : to < 0.4 ? 'start' : 'middle',
    style: { left: percent(from), width: percent(to - from), '--line': line } as CSSProperties,
  };
  const words = (
    <span className="week-tip">
      <bdi>{hours}</bdi> · {item.name}
    </span>
  );
  return item.open ? (
    <button {...bar} aria-label={`יום ${weekdayNames[day]}, ${hours}, ${item.name}`} onClick={item.open}>
      {words}
    </button>
  ) : (
    <span {...bar}>{words}</span>
  );
}
