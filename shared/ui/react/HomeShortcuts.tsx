import { useEffect, useState, type ReactNode } from 'react';
import { localShortcutSettings, readShortcuts, setShortcut, shortcutLimit, validShortcutId } from '../home-shortcuts.js';
import './home-shortcuts.css';

export function HomeShortcutSettings({ devices }: { devices: readonly { id: string; name: string }[] }) {
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState(false);
  useEffect(() => {
    const update = () => setSelected(readShortcuts());
    update();
    window.addEventListener('focus', update);
    window.addEventListener('pageshow', update);
    return () => { window.removeEventListener('focus', update); window.removeEventListener('pageshow', update); };
  }, []);
  if (!localShortcutSettings()) return null;
  const items = devices.filter(item => validShortcutId(item.id));
  return <details className="shortcut-settings"><summary>קיצורים במסך הבית ({selected.length})</summary>
    <p>בחרו את המכשירים שתרצו לשלוט בהם ישירות בדף הבית. עד {shortcutLimit} מכשירים באפליקציה.</p>
    {!items.length && <p>אין מכשירים זמינים לבחירה כרגע.</p>}
    {items.map(item => <label key={item.id}><input type="checkbox" checked={selected.includes(item.id)}
      onChange={event => { setError(!setShortcut(location.port, item.id, event.target.checked)); setSelected(readShortcuts()); }} />
      <bdi>{item.name}</bdi></label>)}
    {error && <p role="alert">לא ניתן לשמור את הקיצור. בדקו את הגדרות האחסון או את מגבלת הקיצורים.</p>}
  </details>;
}

export function ShortcutCard({ name, state, children, notice }: { name: string; state: string; children?: ReactNode; notice?: ReactNode }) {
  return <main className="shortcut-card-inner" aria-label={name}>
    <div className="shortcut-card-title"><h2 dir="auto">{name}</h2><span role="status">{state}</span></div>
    <div className="shortcut-card-controls">{children}</div>
    {notice && <p className="shortcut-card-notice" role="status">{notice}</p>}
  </main>;
}
