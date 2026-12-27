import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  localShortcutSettings,
  readShortcuts,
  setShortcut,
  shortcutLimit,
  validShortcutId,
  observeShortcutSize,
} from '../home-shortcuts.js';
import './home-shortcuts.css';

export function HomeShortcutSettings({ devices }: { devices: readonly { id: string; name: string }[] }) {
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState(false);
  useEffect(() => {
    const update = () => setSelected(readShortcuts());
    update();
    window.addEventListener('focus', update);
    window.addEventListener('pageshow', update);
    return () => {
      window.removeEventListener('focus', update);
      window.removeEventListener('pageshow', update);
    };
  }, []);
  if (!localShortcutSettings()) return null;
  const items = devices.filter(item => validShortcutId(item.id));
  return (
    <details className="shortcut-settings">
      <summary>
        <span className="shortcut-setting-icon" aria-hidden="true">
          <HomeShortcutIcon />
        </span>
        <span className="shortcut-setting-copy">
          <strong>קיצורים במסך הבית</strong>
          <small>גישה מהירה למכשירים שבחרתם</small>
        </span>
        <span className="shortcut-setting-count">
          {selected.length}/{shortcutLimit}
        </span>
      </summary>
      <p>בחרו מה יופיע במסך הבית, עד {shortcutLimit} מכשירים באפליקציה. הבחירה נשמרת במכשיר הזה בלבד.</p>
      {!items.length && <p>אין מכשירים זמינים לבחירה כרגע.</p>}
      <div className="shortcut-choices">
        {items.map(item => (
          <label className="shortcut-choice" key={item.id}>
            <input
              type="checkbox"
              checked={selected.includes(item.id)}
              onChange={event => {
                setError(!setShortcut(location.port, item.id, event.target.checked));
                setSelected(readShortcuts());
              }}
            />
            <bdi>{item.name}</bdi>
            <span className="shortcut-choice-mark" aria-hidden="true" />
          </label>
        ))}
      </div>
      {error && <p role="alert">לא ניתן לשמור את הקיצור. בדקו את הגדרות האחסון או את מגבלת הקיצורים.</p>}
    </details>
  );
}

function HomeShortcutIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3" y="3" width="7" height="7" rx="2" />
      <rect x="14" y="3" width="7" height="7" rx="2" />
      <rect x="3" y="14" width="7" height="7" rx="2" />
      <path d="M17.5 14v7M14 17.5h7" />
    </svg>
  );
}

export function ShortcutSurface({ children, className = '' }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    document.documentElement.dataset.homeShortcut = 'true';
    const cleanup = ref.current ? observeShortcutSize(ref.current) : undefined;
    return () => {
      cleanup?.();
      delete document.documentElement.dataset.homeShortcut;
    };
  }, []);
  return (
    <div ref={ref} className={`shortcut-surface ${className}`}>
      {children}
    </div>
  );
}

export function ShortcutCard({
  name,
  state,
  children,
  notice,
  icon,
  className = '',
}: {
  name: string;
  state: string;
  children?: ReactNode;
  notice?: ReactNode;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <ShortcutSurface>
      <main className={`shortcut-card-inner ${className}`} aria-label={name}>
        <div className="shortcut-card-title">
          {icon && <span className="shortcut-card-icon">{icon}</span>}
          <div className="shortcut-card-copy">
            <h2 dir="auto">{name}</h2>
            <span role="status">{state}</span>
          </div>
        </div>
        {children && <div className="shortcut-card-controls">{children}</div>}
        {notice && (
          <p className="shortcut-card-notice" role="status">
            {notice}
          </p>
        )}
      </main>
    </ShortcutSurface>
  );
}
