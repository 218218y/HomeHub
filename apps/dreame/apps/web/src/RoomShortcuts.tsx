import { decodeShortcuts, type Shortcut } from '../../../packages/api-contracts/decode';
import { useEffect, useState } from 'react';
import { FolderOpen } from 'lucide-react';
import type { MapData } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { localizedRoom } from './map/roomNames';
import { Modal } from './Modal';
import { read } from './api';

type Change = { kind: 'save' | 'import'; shortcut: Shortcut } | { kind: 'remove'; id: string };

function stored(key: string): Shortcut[] {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(entries))
      return entries
        .filter(
          item =>
            item &&
            typeof item.name === 'string' &&
            item.name.trim() &&
            item.name.length <= 40 &&
            Array.isArray(item.rooms) &&
            item.rooms.length > 0 &&
            item.rooms.length <= 63 &&
            item.rooms.every((id: unknown) => typeof id === 'number' && Number.isInteger(id) && id > 0) &&
            new Set(item.rooms).size === item.rooms.length &&
            [0, 1, 2, 3].includes(item.passes),
        )
        .slice(0, 12);
  } catch {
    /* Browser storage is optional. */
  }
  return [];
}

function legacy(storageKey: string, revision: string) {
  try {
    const prefix = storageKey + '.';
    const current = prefix + revision;
    return Object.keys(localStorage)
      .filter(key => key.startsWith(prefix))
      .sort((a, b) => Number(b === current) - Number(a === current) || a.localeCompare(b))
      .flatMap(key =>
        stored(key).map(({ name, rooms, passes }) => ({
          id: crypto.randomUUID(),
          name,
          rooms,
          passes,
          revision: key.slice(prefix.length),
        })),
      )
      .slice(0, 12);
  } catch {
    return [];
  }
}

async function geometrySignatures(map: MapData) {
  const shapes = new Map(map.shapes.map(shape => [shape.id, shape.d]));
  const entries = await Promise.all(
    map.rooms.map(async room => {
      const bytes = new TextEncoder().encode(JSON.stringify([room.center, shapes.get(room.id)]));
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      return [room.id, hex(hash)] as const;
    }),
  );
  return new Map(entries);
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function signature(rooms: number[], geometry: Map<number, string>) {
  if (!rooms.every(id => geometry.has(id))) return undefined;
  const bytes = new TextEncoder().encode(rooms.map(id => `${id}:${geometry.get(id)}`).join('|'));
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

export function RoomShortcuts({
  device,
  csrf,
  map,
  rooms,
  passes,
  demo,
  disabled,
  load,
  t,
}: {
  device: string;
  csrf?: string;
  map: MapData;
  rooms: number[];
  passes: number;
  demo: boolean;
  disabled: boolean;
  load: (rooms: number[], passes: number) => void;
  t: (key: TextKey) => string;
}) {
  const storageKey = `dreame.shortcuts.${device}.${map.id}`;
  const path = `/devices/${encodeURIComponent(device)}/maps/${encodeURIComponent(map.id)}/shortcuts`;
  const revision = map.revision ?? 'undefined';
  const [saved, setSaved] = useState<Shortcut[]>([]);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<string>();
  const [valid, setValid] = useState<{ map: MapData; entries: Shortcut[]; ids: Set<string> }>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const roomNames = new Map(map.rooms.map(room => [room.id, localizedRoom(room, demo, t)]));
  const selected = rooms.map(id => roomNames.get(id) ?? `#${id}`);

  useEffect(() => {
    if (!open) return;
    let active = true;
    async function validate() {
      const result = new Set<string>();
      const geometry = await geometrySignatures(map);
      for (const entry of saved) {
        if (
          entry.rooms.every(id => geometry.has(id)) &&
          (entry.signature ? (await signature(entry.rooms, geometry)) === entry.signature : entry.revision === revision)
        ) {
          result.add(entry.id);
        }
      }
      if (active) setValid({ map, entries: saved, ids: result });
    }
    void validate().catch(() => {
      if (active) setFailed(true);
    });
    return () => {
      active = false;
    };
  }, [map, open, revision, saved]);

  async function refresh() {
    setBusy(true);
    setFailed(false);
    try {
      const marker = storageKey + '-imported';
      let imports: Shortcut[] = [];
      try {
        if (!localStorage.getItem(marker)) imports = legacy(storageKey, revision);
      } catch {
        /* Optional. */
      }
      if (demo) {
        const entries = stored(storageKey);
        const result = [...entries, ...imports.filter(item => !entries.some(entry => entry.name === item.name))].slice(
          0,
          12,
        );
        setSaved(result);
        localStorage.setItem(storageKey, JSON.stringify(result));
      } else {
        let result = await read(path, decodeShortcuts);
        for (const shortcut of imports) {
          if (result.length >= 12) break;
          if (!result.some(entry => entry.name === shortcut.name)) {
            result = await read(path, decodeShortcuts, 'POST', { kind: 'import', shortcut }, csrf);
          }
        }
        setSaved(result);
      }
      try {
        localStorage.setItem(marker, '1');
      } catch {
        /* Import is non-overwriting. */
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  async function update(change: Change) {
    if (!demo) {
      setSaved(await read(path, decodeShortcuts, 'POST', change, csrf));
      return;
    }
    const next =
      change.kind === 'remove'
        ? saved.filter(item => item.id !== change.id)
        : [
            change.shortcut,
            ...saved.filter(item => item.id !== change.shortcut.id && item.name !== change.shortcut.name),
          ].slice(0, 12);
    localStorage.setItem(storageKey, JSON.stringify(next));
    setSaved(next);
  }

  return (
    <div className="station-actions">
      <button
        type="button"
        className="secondary-button"
        disabled={disabled || busy}
        onClick={() => {
          setName('');
          setEditing(undefined);
          setOpen(true);
          void refresh();
        }}
      >
        <FolderOpen size={16} aria-hidden="true" />
        {t('roomShortcuts')}
      </button>
      {open && (
        <Modal title={t('roomShortcuts')} closeLabel={t('close')} close={() => setOpen(false)}>
          {failed && <p role="alert">{t('shortcutsError')}</p>}
          {busy && <p role="status">{t('loading')}</p>}
          {saved.length > 0 && (
            <ul className="schedule-list shortcut-list">
              {saved.map(shortcut => {
                const checked = valid?.map === map && valid.entries === saved;
                const usable = checked && valid.ids.has(shortcut.id);
                return (
                  <li key={shortcut.id}>
                    <div>
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={disabled || busy || !usable}
                        onClick={() => {
                          load([...shortcut.rooms], shortcut.passes);
                          setOpen(false);
                        }}
                      >
                        {shortcut.name}
                      </button>
                      <span>
                        {shortcut.rooms.map(id => roomNames.get(id) ?? `#${id}`).join(' · ')} · {t('passes')}{' '}
                        {shortcut.passes || t('roomDefault')}
                      </span>
                      {checked && !usable && <span role="status">{t('shortcutChanged')}</span>}
                    </div>
                    <div className="feature-toolbar">
                      {checked && !usable && selected.length > 0 && (
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={disabled || busy}
                          onClick={() => {
                            setName(shortcut.name);
                            setEditing(shortcut.id);
                          }}
                        >
                          {t('repairShortcut')}
                        </button>
                      )}
                      <button
                        type="button"
                        className="secondary-button"
                        aria-label={`${t('removeShortcut')} ${shortcut.name}`}
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          setFailed(false);
                          try {
                            await update({ kind: 'remove', id: shortcut.id });
                          } catch {
                            setFailed(true);
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        {t('removeShortcut')}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          {selected.length > 0 && (
            <form
              className="schedule-form"
              onSubmit={async event => {
                event.preventDefault();
                const label = name.trim();
                if (disabled || busy || !label) return;
                setBusy(true);
                setFailed(false);
                try {
                  const hash = await signature(rooms, await geometrySignatures(map));
                  if (!hash) throw new Error('room no longer exists');
                  await update({
                    kind: 'save',
                    shortcut: {
                      id: editing ?? crypto.randomUUID(),
                      name: label,
                      revision,
                      rooms: [...rooms],
                      passes,
                      signature: hash,
                    },
                  });
                  setOpen(false);
                } catch {
                  setFailed(true);
                } finally {
                  setBusy(false);
                }
              }}
            >
              <p>
                {selected.join(' · ')} · {t('passes')} {passes || t('roomDefault')}
              </p>
              <label>
                {t('shortcutName')}
                <input value={name} maxLength={40} onChange={event => setName(event.target.value)} required />
              </label>
              <button type="submit" className="primary-button" disabled={disabled || busy || !name.trim()}>
                {t('saveSetting')}
              </button>
            </form>
          )}
          {selected.length === 0 && <p>{t('shortcutSelect')}</p>}
        </Modal>
      )}
    </div>
  );
}
