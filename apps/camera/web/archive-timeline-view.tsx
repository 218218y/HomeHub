// The ruler of the day: what was recorded, the chosen time, and the days beside it. It follows the playback, so it is
// drawn apart from the workspace around it, in the two places that the workspace keeps for it.
import { Fragment, memo, useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { Icon, IconAsset } from '../../../shared/ui/react/Icon.tsx';
import type {
  PersonStep,
  TimelineActions,
  TimelineCursor,
  TimelineView,
  TimelineViewState,
} from '../public/archive-timeline.js';
import { icons } from './mounted-view.tsx';

/** The place of the ruler, with what stands above it and below it. */
export function Rail({ shown, header, children }: { shown: boolean; header?: ReactNode; children?: ReactNode }) {
  return (
    <section className="archive-day-rail" aria-label="ציר זמן יומי" hidden={!shown}>
      {header && <div className="day-rail-header">{header}</div>}
      <div data-timeline-view="" />
      {children}
    </section>
  );
}

/** The place of the days and of the clock. A compact list opens from one field. */
export function TimelineDates({ compact }: { compact: boolean }) {
  return <div data-timeline-dates={compact ? 'compact' : 'buttons'} />;
}

const emptyStep = { hidden: true, disabled: true, busy: false, title: '' };
const initial: TimelineViewState = {
  day: '',
  dates: [],
  clock: '',
  cursor: { min: 0, max: 1, value: 0, markerHidden: true, markerLeft: 0, text: '' },
  hover: null,
  projection: { segments: [], ticks: [] },
  previous: emptyStep,
  next: emptyStep,
};

function DateControls({
  compact,
  day,
  dates,
  clock,
  chooseDate,
}: Pick<TimelineViewState, 'day' | 'dates' | 'clock'> & {
  compact: boolean;
  chooseDate: (day: string) => void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = strip.current;
    const selected = node?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (node && selected)
      node.scrollLeft +=
        selected.getBoundingClientRect().left -
        node.getBoundingClientRect().left -
        (node.clientWidth - selected.clientWidth) / 2;
  }, [day]);

  return (
    <>
      {compact ? (
        <select
          className="day-rail-dates"
          aria-label="יום הקלטה בציר"
          title={dates.find(item => item.value === day)?.title ?? 'בחירת יום הקלטה'}
          dir="ltr"
          hidden={!day}
          value={day}
          onChange={event => chooseDate(event.currentTarget.value)}
        >
          {dates.map(({ value, label, title }) => (
            <option key={value} value={value} title={title}>
              {label}
            </option>
          ))}
        </select>
      ) : (
        <div ref={strip} className="day-rail-dates" role="group" aria-label="ימי הקלטה">
          {dates.map(({ value, label, title }) => (
            <button
              key={value}
              type="button"
              data-date={value}
              title={title}
              aria-label={title}
              aria-pressed={value === day}
              onClick={() => chooseDate(value)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      <time className="day-rail-clock" dir="ltr" aria-label="שעת צפייה" hidden={compact && !day}>
        {clock}
      </time>
    </>
  );
}

const Coverage = memo(function Coverage({ projection }: Pick<TimelineViewState, 'projection'>) {
  return (
    <>
      <div className="day-rail-spans" aria-hidden="true">
        {projection.segments.map((segment, index) => (
          <span
            key={index}
            className={segment.kind === 'coverage' ? undefined : 'day-rail-' + segment.kind}
            title={segment.kind === 'unloaded' ? 'ההקלטות של היום הזה עדיין לא נטענו' : undefined}
            style={{ left: segment.left + '%', right: segment.right === undefined ? undefined : segment.right + '%' }}
          />
        ))}
      </div>
      <div className="day-rail-ticks" aria-hidden="true">
        {projection.ticks.map((tick, index) => (
          <Fragment key={index}>
            <span className={'day-tick-' + tick.kind} style={{ left: tick.left + '%' }} />
            {tick.caption && (
              <span className="day-tick-label" style={{ left: tick.caption.leftPx }}>
                {tick.caption.text}
              </span>
            )}
          </Fragment>
        ))}
      </div>
    </>
  );
});

function Cursor({ min, max, value, text, markerLeft, markerHidden }: TimelineCursor) {
  const input = useRef<HTMLInputElement>(null);
  // Keep the native change event usable for assistive technology. The
  // controller owns keyboard and pointer playback actions.
  useLayoutEffect(() => {
    if (input.current) input.current.value = String(value);
  }, [min, max, value]);
  return (
    <>
      <div className="day-rail-marker" aria-hidden="true" hidden={markerHidden} style={{ left: markerLeft + '%' }} />
      <input
        ref={input}
        type="range"
        min={min}
        max={max}
        step="1"
        defaultValue={0}
        aria-label="שעה בציר ההקלטות"
        aria-valuetext={text}
        title="גלגלת או צביטה לזום · גרירה לניווט · מקלדת: חצים, + ו־−"
      />
    </>
  );
}

function Step({
  direction,
  step,
  choosePerson,
}: Pick<TimelineActions, 'choosePerson'> & { direction: -1 | 1; step: PersonStep }) {
  const previous = direction < 0;
  return (
    <button
      type="button"
      className={'icon-button day-rail-person-step day-rail-person-' + (previous ? 'previous' : 'next')}
      aria-label={previous ? 'אירוע האדם הקודם' : 'אירוע האדם הבא'}
      title={step.title}
      aria-busy={step.busy}
      hidden={step.hidden}
      disabled={step.disabled}
      onClick={() => choosePerson(direction)}
    >
      <Icon name={previous ? 'chevron-left' : 'chevron-right'} />
    </button>
  );
}

/** @param overlay The part of a workspace that keeps the places of the ruler and of the days. */
export function mountArchiveTimeline(
  overlay: Element,
  { chooseDate, choosePerson }: TimelineActions,
  iconAsset = icons,
): TimelineView {
  const slot = overlay.querySelector('[data-timeline-view]');
  const dates = overlay.querySelector<HTMLElement>('[data-timeline-dates]');
  if (!slot || !dates) throw new Error('Missing archive timeline slots');
  const compact = dates.dataset.timelineDates === 'compact';
  const root = createRoot(slot);
  let state = initial;
  let disposed = false;
  const render = () => {
    root.render(
      <IconAsset.Provider value={iconAsset}>
        {createPortal(
          <DateControls
            compact={compact}
            day={state.day}
            dates={state.dates}
            clock={state.clock}
            chooseDate={chooseDate}
          />,
          dates,
        )}
        <div className="day-rail-navigation" dir="ltr">
          <Step direction={-1} step={state.previous} choosePerson={choosePerson} />
          <div className="day-rail-track">
            <Coverage projection={state.projection} />
            <div
              className="day-rail-hover"
              aria-hidden="true"
              hidden={state.hover === null}
              style={{ left: (state.hover ?? 0) + '%' }}
            />
            <Cursor {...state.cursor} />
          </div>
          <Step direction={1} step={state.next} choosePerson={choosePerson} />
        </div>
      </IconAsset.Provider>,
    );
  };
  flushSync(render);
  const track = slot.querySelector<HTMLElement>('.day-rail-track');
  const range = track?.querySelector('input');
  if (!track || !range) {
    root.unmount();
    throw new Error('Missing archive timeline controls');
  }
  return {
    track,
    range,
    update(change) {
      if (disposed) return;
      state = { ...state, ...change };
      render();
    },
    dispose() {
      disposed = true;
      root.unmount();
    },
  };
}
