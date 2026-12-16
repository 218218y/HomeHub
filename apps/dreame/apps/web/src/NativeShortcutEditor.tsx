import { useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Save, Trash2 } from 'lucide-react';
import type { MapData, NativeShortcutDetail, NativeShortcutEdit, NativeShortcutList, NativeShortcutStage, NativeShortcutTask } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { localizedRoom } from './MapView';

type Draft = { kind: 'create' | 'content' | 'rename'; name: string; mapId: string; mapRevision: string; catalogueRevision?: string; detail?: NativeShortcutDetail; stages: NativeShortcutStage[] };
export function shortcutDraft(kind: Draft['kind'], map: MapData, catalogue: NativeShortcutList, detail?: NativeShortcutDetail): Draft {
  return { kind, name: kind === 'create' ? '' : detail?.shortcut.name ?? '', mapId: map.id, mapRevision: map.revision ?? '',
    catalogueRevision: catalogue.catalogueRevision, detail, stages: kind === 'create' ? [{ rooms: [] }] : (detail?.tasks ?? []).map((rooms, source) => ({ source, rooms: rooms.map(room => ({ ...room })) })) };
}
export type NativeDraft = Draft;
const modes = ['sweep', 'mop', 'both', 'sweepThenMop'] as const;
const powers = ['quiet', 'standard', 'strong', 'turbo'] as const;
const routes = ['standard', 'intensive', 'slow', 'quick'] as const;
const defaultRoom = (roomId: number): NativeShortcutTask => ({ roomId, mode: 'sweep', suction: 'standard', passes: 1, wetness: null, route: null });
function moved<T>(items: T[], index: number, delta: number): T[] {
  const next = [...items]; const target = index + delta;
  if (target >= 0 && target < next.length) [next[index], next[target]] = [next[target], next[index]];
  return next;
}

export function NativeShortcutEditor({ initial, map, disabled, save, cancel, t }: {
  initial: Draft; map: MapData; disabled: boolean; save: (edit: NativeShortcutEdit) => void; cancel: () => void; t: (key: TextKey) => string;
}) {
  const [name, setName] = useState(initial.name);
  const [stages, setStages] = useState(initial.stages);
  const [confirm, setConfirm] = useState(false);
  const rename = initial.kind === 'rename';
  const editName = initial.kind !== 'content';
  const rooms = map.rooms.filter(room => room.id >= 1 && room.id <= 63);
  const mapMatches = initial.mapId === map.id && initial.mapRevision === map.revision;
  const validName = !!name.trim() && [...name.trim()].length <= 100 && !/[\u0000-\u001f\u007f-\u009f]/.test(name);
  const validStages = stages.length >= 1 && stages.length <= 6 && stages.every(stage => stage.rooms.length > 0 && stage.rooms.every(task => rooms.some(room => room.id === task.roomId)));
  const ready = !disabled && mapMatches && (!editName || validName) && (rename || validStages);
  const replace = (index: number, next: NativeShortcutStage) => { setConfirm(false); setStages(old => old.map((stage, i) => i === index ? next : stage)); };
  const patchRoom = (index: number, roomId: number, patch: Partial<NativeShortcutTask>) => {
    const stage = stages[index]; replace(index, { ...stage, rooms: stage.rooms.map(room => room.roomId === roomId ? { ...room, ...patch } : room) });
  };
  function submit() {
    if (!ready) return;
    if (!confirm) { setConfirm(true); return; }
    const mapScope = { mapId: initial.mapId, mapRevision: initial.mapRevision };
    if (initial.kind === 'create' && initial.catalogueRevision) save({ operation: 'create', ...mapScope, catalogueRevision: initial.catalogueRevision, name: name.trim(), stages });
    else if (initial.detail) {
      const target = { ...mapScope, id: initial.detail.shortcut.id, revision: initial.detail.revision };
      if (rename) save({ operation: 'rename', ...target, name: name.trim() });
      else save({ operation: 'content', ...target, stages });
    }
  }
  return <section className="native-editor">
    <header className="native-editor-header"><div><h3>{t(rename ? 'nativeRename' : initial.kind === 'create' ? 'nativeCreate' : 'nativeEdit')}</h3><small>{map.name} · {rename ? initial.name : `${stages.length} / 6 ${t('nativeStages')}`}</small></div></header>
    {editName && <label className="native-field">{t('nativeName')}<input value={name} maxLength={100} disabled={disabled} onChange={event => { setName(event.target.value); setConfirm(false); }}/></label>}
    {!rename && stages.map((stage, index) => <section key={index} className="native-editor-stage">
      <header><span className="native-stage-number">{index + 1}</span><strong>{t('nativeStage')} {index + 1}</strong><span className="native-stage-actions">
        <button type="button" className="icon-button" title={t('nativeUp')} aria-label={`${t('nativeUp')} ${t('nativeStage')} ${index + 1}`} disabled={disabled || index === 0} onClick={() => { setStages(moved(stages, index, -1)); setConfirm(false); }}><ArrowUp size={16}/></button>
        <button type="button" className="icon-button" title={t('nativeDown')} aria-label={`${t('nativeDown')} ${t('nativeStage')} ${index + 1}`} disabled={disabled || index === stages.length - 1} onClick={() => { setStages(moved(stages, index, 1)); setConfirm(false); }}><ArrowDown size={16}/></button>
        <button type="button" className="icon-button" aria-label={`${t('nativeRemoveStage')} ${index + 1}`} disabled={disabled || stages.length === 1} onClick={() => { setStages(stages.filter((_, i) => i !== index)); setConfirm(false); }}><Trash2 size={16}/></button>
      </span></header>
      <div className="native-room-picks" aria-label={t('nativePickRooms')}>
        {rooms.map(room => { const chosen = stage.rooms.some(task => task.roomId === room.id); return <button type="button" key={room.id} className="secondary-button" aria-pressed={chosen} disabled={disabled} onClick={() => replace(index, { ...stage, rooms: chosen ? stage.rooms.filter(task => task.roomId !== room.id) : [...stage.rooms, defaultRoom(room.id)] })}>{localizedRoom(room, false, t)}</button>; })}
      </div>
      {!stage.rooms.length && <p className="info-copy">{t('nativePickRooms')}</p>}
      {stage.rooms.map((task, roomIndex) => { const room = rooms.find(room => room.id === task.roomId); return <div className="native-room-editor" key={task.roomId}>
        <header><strong>{roomIndex + 1}. {room ? localizedRoom(room, false, t) : `#${task.roomId}`}</strong><span className="native-stage-actions">
          <button type="button" className="icon-button" aria-label={`${t('nativeUp')} #${task.roomId}`} disabled={disabled || roomIndex === 0} onClick={() => replace(index, { ...stage, rooms: moved(stage.rooms, roomIndex, -1) })}><ArrowUp size={14}/></button>
          <button type="button" className="icon-button" aria-label={`${t('nativeDown')} #${task.roomId}`} disabled={disabled || roomIndex === stage.rooms.length - 1} onClick={() => replace(index, { ...stage, rooms: moved(stage.rooms, roomIndex, 1) })}><ArrowDown size={14}/></button>
        </span></header>
        <div className="native-room-fields">
          <label className="native-field">{t('mode')}<select value={task.mode} disabled={disabled} onChange={event => { const mode = event.target.value as NativeShortcutTask['mode']; patchRoom(index, task.roomId, { mode, wetness: mode === 'sweep' ? null : task.wetness ?? 16, route: mode === 'sweep' ? null : mode === 'both' ? 'standard' : task.route ?? 'standard' }); }}>{modes.map(mode => <option key={mode} value={mode}>{t(mode)}</option>)}</select></label>
          <label className="native-field">{t('nativePasses')}<select value={task.passes} disabled={disabled} onChange={event => patchRoom(index, task.roomId, { passes: Number(event.target.value) })}>{[1, 2, 3].map(n => <option key={n} value={n}>×{n}</option>)}</select></label>
          {task.mode !== 'mop' && <label className="native-field">{t('suction')}<select value={task.suction} disabled={disabled} onChange={event => patchRoom(index, task.roomId, { suction: event.target.value as NativeShortcutTask['suction'] })}>{powers.map(power => <option key={power} value={power}>{t(power)}</option>)}</select></label>}
          {task.mode !== 'sweep' && <><label className="native-field">{t('wetness')} · {task.wetness}<input type="range" min={1} max={32} value={task.wetness ?? 16} disabled={disabled} onChange={event => patchRoom(index, task.roomId, { wetness: Number(event.target.value) })}/></label>
          <label className="native-field">{t('nativeRoute')}<select value={task.route ?? 'standard'} disabled={disabled || task.mode === 'both'} onChange={event => patchRoom(index, task.roomId, { route: event.target.value as NativeShortcutTask['route'] })}>{routes.map(route => <option key={route} value={route}>{t(route)}</option>)}</select></label></>}
        </div>
      </div>; })}
    </section>)}
    {!rename && <button type="button" className="secondary-button" disabled={disabled || stages.length >= 6} onClick={() => { setStages([...stages, { rooms: [] }]); setConfirm(false); }}><Plus size={16}/>{t('nativeAddStage')}</button>}
    {!mapMatches && <p role="alert" className="dialog-error">{t('nativeDraftStale')}</p>}
    {confirm && <p role="status" className="native-save-confirm">{t('nativeSaveConfirm')}</p>}
    <footer className="native-editor-footer"><button type="button" className="secondary-button" onClick={cancel} disabled={disabled}>{t('close')}</button><button type="button" className="primary-button" disabled={!ready} onClick={submit}><Save size={17}/>{t(confirm ? 'nativeConfirmSave' : 'nativeSave')}</button></footer>
  </section>;
}
