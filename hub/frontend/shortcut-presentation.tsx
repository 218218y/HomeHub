import { useCallback, useEffect, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { AppArtwork } from './home-grid.tsx';

/** What the dashboard knows about a shortcut before its device answers. */
export type ShortcutFrame = {
  app: string;
  icon?: string;
  /** Where the full application opens; nothing while it cannot be opened. */
  href?: string;
  remove: () => void;
  /** Absent when there is nothing to put in order. */
  reorder?: (event: KeyboardEvent<HTMLElement>) => void;
};

/** The top of every shortcut card: the device, its application and connection, and the card's own buttons. */
export function ShortcutHeading({
  frame,
  name,
  online,
  status,
}: {
  frame: ShortcutFrame;
  name?: string;
  online?: boolean;
  status?: string;
}) {
  const { app, icon, href, remove, reorder } = frame;
  return (
    <header title={reorder ? 'לחיצה ארוכה וגרירה לסידור' : undefined}>
      <div
        className="shortcut-title"
        role={reorder ? 'group' : undefined}
        tabIndex={reorder ? 0 : undefined}
        aria-keyshortcuts={reorder ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
        aria-label={reorder ? app + ' · לסידור באמצעות המקלדת: Alt וחץ למעלה או למטה' : undefined}
        onKeyDown={reorder}
      >
        {icon && (
          <span className="shortcut-app-icon" aria-hidden="true">
            <Icon name={icon} />
          </span>
        )}
        <div>
          <h3 dir="auto">{name ?? app}</h3>
          {status !== undefined && (
            <p>
              {name !== undefined && <bdi>{app}</bdi>}
              <span className="shortcut-status" role="status" data-online={online}>
                {status}
              </span>
            </p>
          )}
        </div>
      </div>
      <div className="shortcut-tools">
        <a href={href} aria-label={'פתיחת ' + app} title="פתיחת האפליקציה">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M8 5H19V16M19 5 5 19" />
          </svg>
        </a>
        <button type="button" onClick={remove} aria-label={'הסרת קיצור של ' + app} title="הסרת הקיצור בלבד">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </button>
      </div>
    </header>
  );
}

/** A card whose device cannot be shown now. It keeps the size of a full card, so nothing moves when it can. */
export function ShortcutUnavailable({ frame, children }: { frame: ShortcutFrame; children: ReactNode }) {
  return (
    <>
      <ShortcutHeading frame={frame} />
      <p className="home-shortcut-unavailable" role="status">
        {children}
      </p>
    </>
  );
}

export type ShortcutNotice = { text: string; done?: boolean };
const doneMs = 4500;

/** The outcome of the last command. A success leaves by itself; anything else stays until the next command. */
export function useShortcutNotice() {
  const [notice, show] = useState<ShortcutNotice>();
  useEffect(() => {
    if (!notice?.done) return;
    const timer = setTimeout(() => show(current => (current === notice ? undefined : current)), doneMs);
    return () => clearTimeout(timer);
  }, [notice]);
  return [notice, useCallback((text = '', done = false) => show(text ? { text, done } : undefined), [])] as const;
}

/** The main reading of the device over its illustration, with the facts that belong to it. */
export function ShortcutReading({
  art,
  label,
  value,
  unit,
  facts,
  notice,
  children,
}: {
  art: string;
  label: string;
  value: string | number;
  unit?: string;
  facts: readonly string[];
  notice?: ShortcutNotice;
  children?: ReactNode;
}) {
  return (
    <div className="shortcut-reading">
      <div className="shortcut-illustration">
        <AppArtwork art={art} />
      </div>
      <span className="shortcut-reading-label">{label}</span>
      <div className="shortcut-reading-value" dir={unit ? 'ltr' : 'auto'}>
        <bdi>{value}</bdi>
        {unit && <bdi className="shortcut-reading-unit">{unit}</bdi>}
      </div>
      {children}
      <div className="shortcut-facts" data-covered={notice?.done || undefined}>
        <ul>
          {facts.map((fact, i) => (
            <li key={i}>
              <bdi>{fact}</bdi>
            </li>
          ))}
        </ul>
        {notice?.done && (
          <p className="shortcut-done" role="status">
            {notice.text}
          </p>
        )}
      </div>
      {notice && !notice.done && (
        <p className="native-shortcut-notice" role="status">
          {notice.text}
        </p>
      )}
    </div>
  );
}
