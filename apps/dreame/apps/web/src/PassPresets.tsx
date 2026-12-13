import { useEffect, useRef, useState } from 'react';
import { Bookmark, Save, Trash2 } from 'lucide-react';
import type { Mode, PassPreset } from '../../../packages/api-contracts';
import { decodePassPresets } from '../../../packages/api-contracts/decode';
import type { TextKey } from '../../../packages/i18n';
import { ApiError, read } from './api';

export function PassPresets({ device, floor, revision, csrf, mode, draft, disabled, load, t }: {
  device: string; floor: string; revision: string; csrf: string; draft: Omit<PassPreset, 'id' | 'name'> | undefined;
  mode: Mode | undefined; disabled: boolean; load(preset: PassPreset): void; t(key: TextKey): string;
}) {
  const [saved, setSaved] = useState<PassPreset[]>([]);
  const [selected, setSelected] = useState<PassPreset>();
  const [name, setName] = useState('');
  const [notice, setNotice] = useState<TextKey>();
  const [busy, setBusy] = useState(false);
  const activeMutation = useRef(false);
  const refreshFence = useRef(0);
  const endpoint = `/devices/${encodeURIComponent(device)}/maps/${encodeURIComponent(floor)}/pass-presets`;
  useEffect(() => {
    const abort = new AbortController();
    let reading = false;
    async function refresh() {
      if (activeMutation.current || reading) return;
      reading = true;
      const fence = refreshFence.current;
      try {
        const items = await read(endpoint, decodePassPresets, 'GET', undefined, undefined, abort.signal);
        if (!abort.signal.aborted && fence === refreshFence.current) setSaved(items);
      } catch {
        if (!abort.signal.aborted && fence === refreshFence.current) setNotice('passPresetUnavailable');
      } finally { reading = false; }
    }
    void refresh();
    const clock = window.setInterval(() => void refresh(), 6000);
    return () => { abort.abort(); window.clearInterval(clock); };
  }, [endpoint]);

  const current = selected && saved.find(item => item.id === selected.id);
  const changed = Boolean(selected && JSON.stringify(selected) !== JSON.stringify(current));
  const cleanName = name.trim();
  const maySave = Boolean(draft && cleanName && [...cleanName].length <= 40 &&
    !/\p{Cc}/u.test(cleanName) && !saved.some(item => item.name === cleanName && item.id !== selected?.id) &&
    (selected || saved.length < 12) && !changed && !disabled && !busy);
  async function update(remove: boolean) {
    if (activeMutation.current || disabled || changed || (remove ? !selected : !maySave || !draft)) return;
    activeMutation.current = true;
    refreshFence.current++;
    setBusy(true); setNotice(undefined);
    const next = draft && { ...draft, id: selected?.id ?? crypto.randomUUID(), name: cleanName };
    try {
      const items = await read(endpoint, decodePassPresets, 'POST', remove
        ? { action: 'remove', expected: selected } : { action: 'save', expected: selected ?? null, preset: next }, csrf);
      setSaved(items);
      setSelected(remove ? undefined : items.find(item => item.id === next?.id));
      if (remove) setName('');
      setNotice(remove ? 'passPresetRemoved' : 'passPresetSaved');
    } catch (error) {
      setNotice(error instanceof ApiError && error.status === 409 ? 'passPresetChanged' : 'passPresetUnavailable');
    } finally { activeMutation.current = false; setBusy(false); }
  }
  function choose(id: string) {
    const choice = saved.find(item => item.id === id);
    setSelected(choice);
    setName(choice?.name ?? '');
    setNotice(undefined);
  }
  return <section className="independent-native pass-presets" aria-label={t('passPresetTitle')}>
    <strong><Bookmark size={15} aria-hidden="true"/> {t('passPresetTitle')}</strong>
    <p className="info-copy">{t('passPresetHelp')}</p>
    <div className="independent-native-picker">
      <label>{t('passPresetTitle')}<select value={selected?.id ?? ''} disabled={busy} onChange={event => choose(event.target.value)}>
        <option value="">{t('passPresetNew')}</option>
        {saved.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <button type="button" className="secondary-button" disabled={!current || changed || disabled || busy ||
        current.mapRevision !== revision || mode !== current.mode} onClick={() => { if (current) load(current); }}>
        {t('passPresetLoad')}
      </button>
    </div>
    <label>{t('passPresetName')} <input dir="auto" type="text" value={name} disabled={busy || disabled}
      onChange={event => setName(event.target.value)} /></label>
    <div className="station-actions">
      <button type="button" className="secondary-button" disabled={!maySave} onClick={() => void update(false)}>
        <Save size={16} aria-hidden="true"/>{t('passPresetSave')}
      </button>
      {selected && <button type="button" className="secondary-button" disabled={!current || changed || disabled || busy}
        onClick={() => { if (window.confirm(t('passPresetDeleteConfirm'))) void update(true); }}>
        <Trash2 size={16} aria-hidden="true"/>{t('passPresetDelete')}
      </button>}
    </div>
    {current && !changed && (current.mapRevision !== revision || current.mode !== mode) &&
      <p className="info-copy" role="status">{t('passPresetMatch')}</p>}
    {changed && <p className="info-copy" role="status">{t('passPresetChanged')}</p>}
    {notice && <p className="info-copy" role="status">{t(notice)}</p>}
  </section>;
}
