import { useState } from 'react';
import type { MapData } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { localizedRoom } from './MapView';
import { Modal } from './Modal';

type Shortcut = { name: string; rooms: number[]; passes: number };

export function RoomShortcuts({ storageKey, map, rooms, passes, demo, disabled, load, t }: {
  storageKey: string; map: MapData; rooms: number[]; passes: number; demo: boolean; disabled: boolean;
  load: (rooms: number[], passes: number) => void; t: (key: TextKey) => string;
}) {
  const [saved, setSaved] = useState<Shortcut[]>(() => {
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
      if (Array.isArray(stored)) return stored.filter(item => item && typeof item.name === 'string'
        && Array.isArray(item.rooms) && item.rooms.length > 0
        && item.rooms.every((id: unknown) => map.rooms.some(room => room.id === id))
        && new Set(item.rooms).size === item.rooms.length && [0, 1, 2, 3].includes(item.passes)).slice(0, 12);
    } catch { /* Browser storage is optional. */ }
    return [];
  });
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const selected = rooms.map(id => map.rooms.find(room => room.id === id))
    .map(room => room ? localizedRoom(room, demo, t) : '—');
  function update(next: Shortcut[]) {
    setSaved(next);
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* Browser storage is optional. */ }
  }
  return <div className="station-actions">
    <button type="button" className="secondary-button" disabled={disabled || (!rooms.length && !saved.length)}
      onClick={() => { setName(''); setOpen(true); }}>{t('roomShortcuts')}</button>
    {open && <Modal title={t('roomShortcuts')} closeLabel={t('close')} close={() => setOpen(false)}>
      {saved.length > 0 && <ul className="schedule-list">
        {saved.map(shortcut => <li key={shortcut.name}>
          <button type="button" className="secondary-button" disabled={disabled}
            onClick={() => { load([...shortcut.rooms], shortcut.passes); setOpen(false); }}>{shortcut.name}</button>
          <button type="button" className="secondary-button" aria-label={`${t('removeShortcut')} ${shortcut.name}`}
            onClick={() => update(saved.filter(item => item !== shortcut))}>{t('removeShortcut')}</button>
        </li>)}
      </ul>}
      {selected.length > 0 && <form className="schedule-form" onSubmit={event => {
        event.preventDefault();
        const label = name.trim();
        if (disabled || !label) return;
        update([{ name: label, rooms: [...rooms], passes }, ...saved.filter(item => item.name !== label)].slice(0, 12));
        setOpen(false);
      }}>
        <p>{selected.join(' · ')} · {t('passes')} {passes || t('roomDefault')}</p>
        <label>{t('shortcutName')}<input value={name} maxLength={40} onChange={event => setName(event.target.value)} required/></label>
        <button type="submit" className="primary-button" disabled={disabled || !name.trim()}>{t('saveSetting')}</button>
      </form>}
    </Modal>}
  </div>;
}
