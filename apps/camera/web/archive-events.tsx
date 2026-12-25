// The events that Xiaomi marked on the shown day, with their pictures. A day can have hundreds of pictures, so they are
// fetched only for the events that are on the screen, two at a time.
import { memo, useEffect, useReducer, useRef } from 'react';
import { Icon } from '../../../shared/ui/react/Icon.tsx';
import type { EventRow, EventsView } from '../public/archive-events.js';
import type { Menu } from '../public/archive-view.js';
import { ArchiveMenu } from './archive-menu.tsx';

const kinds = { person: 'אדם', motion: 'תנועה', unknown: 'סוג לא ידוע' };
const title = 'אירועי אדם ותנועה';

const atOnce = 2;
type Pictures = Record<'waiting' | 'loading' | 'loaded' | 'failed', readonly string[]>;
const noPictures: Pictures = { waiting: [], loading: [], loaded: [], failed: [] };
type PictureNews =
  | { type: 'moved'; near: string[]; away: string[] }
  | { type: 'finished'; picture: string; loaded: boolean }
  | { type: 'closed' };

/** A picture that started continues when it is scrolled away. One that failed is tried again when it comes back. */
function picturesAfter(state: Pictures, news: PictureNews): Pictures {
  if (news.type === 'closed') return { ...noPictures, loaded: state.loaded };
  let { waiting, loading, loaded, failed } = state;
  if (news.type === 'moved') {
    const known = [...waiting, ...loading, ...loaded];
    waiting = [
      ...waiting.filter(picture => !news.away.includes(picture)),
      ...new Set(news.near.filter(picture => !known.includes(picture))),
    ];
  } else if (loading.includes(news.picture)) {
    const others = (list: readonly string[]) => list.filter(picture => picture !== news.picture);
    loading = others(loading);
    failed = others(failed);
    if (news.loaded) loaded = [...loaded, news.picture];
    else failed = [...failed, news.picture];
  }
  const started = waiting.slice(0, atOnce - loading.length);
  return { waiting: waiting.slice(started.length), loading: [...loading, ...started], loaded, failed };
}

/** Which pictures of the open list are on the screen or near it. */
function useNearPictures(open: boolean, rows: readonly EventRow[]) {
  const list = useRef<HTMLUListElement>(null);
  const [pictures, inform] = useReducer(picturesAfter, noPictures);
  useEffect(() => {
    if (!open || !list.current) return undefined;
    const observer = new IntersectionObserver(
      entries => {
        const those = (near: boolean) =>
          entries.flatMap(({ target, isIntersecting }) =>
            isIntersecting === near && target instanceof HTMLElement ? (target.dataset.url ?? []) : [],
          );
        inform({ type: 'moved', near: those(true), away: those(false) });
      },
      { root: list.current.parentElement, rootMargin: '100px' },
    );
    for (const picture of list.current.querySelectorAll('img')) observer.observe(picture);
    return () => observer.disconnect();
  }, [open, rows]);
  useEffect(() => (open ? () => inform({ type: 'closed' }) : undefined), [open]);
  return { list, pictures, inform };
}

function EventList({
  open,
  rows,
  choose,
}: {
  open: boolean;
  rows: readonly EventRow[];
  choose: ((event: EventRow) => void) | undefined;
}) {
  const { list, pictures, inform } = useNearPictures(open, rows);
  return (
    <ul ref={list} className="archive-person-list">
      {rows.map(row => {
        const { id, kind, time, picture, available } = row;
        const loaded = picture !== undefined && pictures.loaded.includes(picture);
        return (
          <li key={id}>
            <button
              type="button"
              className="button"
              data-kind={kind}
              disabled={!available}
              onClick={() => choose?.(row)}
            >
              <span className="archive-event-label">
                <time dir="ltr">{time}</time>
                {kinds[kind]}
                {!available && ' · אין כיסוי בכרטיס'}
              </span>
              {picture && (
                <span
                  className={'archive-event-thumbnail' + (pictures.failed.includes(picture) ? ' image-failed' : '')}
                >
                  <img
                    alt=""
                    decoding="async"
                    data-url={picture}
                    data-loaded={loaded || undefined}
                    src={loaded || pictures.loading.includes(picture) ? picture : undefined}
                    onLoad={() => inform({ type: 'finished', picture, loaded: true })}
                    onError={() => inform({ type: 'finished', picture, loaded: false })}
                  />
                  <span className="archive-event-image-fallback">תמונה לא זמינה</span>
                </span>
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** The workspace around it is drawn again whenever the playing moves on. The long list is not. */
export const EventPanel = memo(function EventPanel({
  events: { supported, day, notice, rows },
  menu,
  open,
  choose,
  compact = false,
}: {
  events: EventsView;
  menu: Menu | undefined;
  open: ((menu: Menu | undefined) => void) | undefined;
  choose: ((event: EventRow) => void) | undefined;
  /** Only a picture on the button, for a row that has little room. */
  compact?: boolean;
}) {
  const shown = menu === 'events';
  return (
    <ArchiveMenu
      name="events"
      open={shown}
      choose={open}
      className="archive-person-events"
      panelClass="archive-event-content"
      hidden={!supported}
      onPicture
      button={{ label: title, title: notice, face: compact ? <Icon name="event" /> : title }}
    >
      <p className="archive-events-notice" role="status">
        {notice}
      </p>
      <EventList key={day} open={shown} rows={rows} choose={choose} />
    </ArchiveMenu>
  );
});
