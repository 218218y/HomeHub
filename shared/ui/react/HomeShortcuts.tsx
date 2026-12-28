import { useEffect, useState } from 'react';
import {
  localShortcutSettings,
  readShortcuts,
  setShortcut,
  shortcutLimit,
  validShortcutId,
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
