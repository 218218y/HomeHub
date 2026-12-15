import { useEffect, useRef, useState } from 'react';
import { CalendarPlus, Clock3, Pencil, SlidersHorizontal, RefreshCw, Trash2 } from 'lucide-react';
import { isClockTime, type Receipt, type Schedule, type ScheduleChange, type ScheduleDraft, type ScheduleList, type ScheduleRoomSettings, type Snapshot } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { localizedRoom } from './MapView';
import { Modal } from './Modal';
import { demoMaps } from './demo';
import type { MapRepository } from './map-repository';
import { useLiveMap } from './useLiveMap';

const days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
const modes = ['sweep', 'mop', 'both'] as const;
const suction = ['quiet', 'standard', 'strong', 'turbo'] as const;
const validRoomSettings = (task: ScheduleRoomSettings) => Number.isInteger(task.passes) && task.passes >= 1 && task.passes <= 3
  && Number.isInteger(task.suction) && task.suction >= 0 && task.suction <= 3
  && Number.isInteger(task.mode) && task.mode >= 0 && task.mode <= 2
  && Number.isInteger(task.wetness) && task.wetness >= 1 && task.wetness <= 32;

export function Schedules({ snapshot, demo, t, load, mapRepository, save, openJournal }: {
  snapshot: Snapshot; demo: boolean; t: (key: TextKey) => string;
  load: (signal: AbortSignal) => Promise<ScheduleList>;
  mapRepository: MapRepository;
  save: (change: ScheduleChange, revision: string) => Promise<Receipt | undefined>;
  openJournal: () => void;
}) {
  const [list, setList] = useState<ScheduleList | undefined>(() => demo ? { supported: true, items: [] } : undefined);
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<ScheduleDraft>();
  const [draftRevision, setDraftRevision] = useState<string>();
  const [timing, setTiming] = useState<{ original: Schedule; time: string; days: boolean[]; revision?: string }>();
  const [roomEdit, setRoomEdit] = useState<{ original: Schedule; tasks: ScheduleRoomSettings[]; revision?: string }>();
  const [deleteId, setDeleteId] = useState<number>();
  const [deleteRevision, setDeleteRevision] = useState<string>();
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const [failed, setFailed] = useState(false);
  const active = snapshot.activeMap;
  const revision = snapshot.maps.find(item => item.id === active)?.revision;
  const online = snapshot.connection === 'online' && !!snapshot.device;
  useEffect(() => {
    if (demo) return;
    setList(undefined); setDraft(undefined); setTiming(undefined); setRoomEdit(undefined); setDeleteId(undefined);
    if (!online) return;
    const abort = new AbortController();
    setFailed(false);
    load(abort.signal).then(value => {
      if (!Array.isArray(value.items) || (value.supported && typeof value.revision !== 'string')) throw new Error('invalid schedules');
      if (!abort.signal.aborted) setList(value);
    }).catch(() => {
      if (!abort.signal.aborted) setFailed(true);
    });
    return () => abort.abort();
  }, [load, demo, online, attempt]);
  const floor = useLiveMap(mapRepository, !demo && online ? snapshot.device?.id : undefined, active ?? '', revision ?? '');
  const map = demo ? demoMaps[active ?? ''] : floor.current ? floor.map : undefined;
  const rooms = map?.rooms ?? [];
  const names = new Map(rooms.map(room => [room.id, localizedRoom(room, demo, t)]));
  const blocked = Boolean(list?.blocked);
  const canAdd = (demo || (typeof snapshot.wetness === 'number' && snapshot.freshness?.geometry !== 'stale')) && rooms.length > 0;
  function reload() {
    if (demo) return;
    setDraft(undefined); setTiming(undefined); setRoomEdit(undefined); setDeleteId(undefined); setList(undefined);
    setAttempt(value => value + 1);
    floor.retry();
  }
  function invalidateWrite() {
    setDraft(undefined); setTiming(undefined); setRoomEdit(undefined); setDeleteId(undefined); setList(undefined);
    setFailed(true);
  }
  async function write(change: ScheduleChange, base: string | undefined) {
    if (writing.current || busy || failed || blocked || !online || !list?.supported || (!demo && (!base || base !== list.revision))) return;
    writing.current = true;
    setBusy(true);
    setFailed(false);
    try {
      if (demo) {
        setList(current => {
          const items = current?.items ?? [];
          if (change.kind === 'toggle') return { supported: true, items: items.map(item => item.id === change.id ? { ...item, enabled: change.enabled } : item) };
          if (change.kind === 'editTiming') return { supported: true, items: items.map(item => item.id === change.id ? { ...item, time: change.time, days: change.days } : item) };
          if (change.kind === 'editRooms') return { supported: true, items: items.map(item => item.id === change.id ? { ...item, roomTasks: change.tasks } : item) };
          if (change.kind === 'delete') return { supported: true, items: items.filter(item => item.id !== change.id) };
          const { time, days, weekly, rooms } = change.draft;
          const id = Math.max(0, ...items.map(item => item.id)) + 1;
          return { supported: true, items: [...items, { id, time, days, weekly, rooms, enabled: true, timingEditable: true, roomTasks: rooms.map(room => ({ room, passes: change.draft.passes, suction: change.draft.suction, mode: change.draft.mode, wetness: change.draft.wetness })) }] };
        });
      } else {
        if (!base || (await save(change, base))?.status !== 'verified') {
          invalidateWrite();
          return;
        }
        reload();
      }
      setDraft(undefined);
      setTiming(undefined);
      setRoomEdit(undefined);
      setDeleteId(undefined);
    } catch {
      invalidateWrite();
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }
  function add() {
    if (!active) return;
    setDraftRevision(list?.revision);
    setDraft({ floor: active, mapRevision: revision ?? '', rooms: [], time: '09:00', days: days.map(() => true), weekly: true, passes: 1,
      suction: Math.max(0, ['quiet', 'standard', 'strong', 'turbo'].indexOf(snapshot.suction ?? 'standard')),
      mode: Math.max(0, modes.indexOf(snapshot.mode === 'sweepThenMop' || !snapshot.mode ? 'both' : snapshot.mode)),
      wetness: snapshot.wetness ?? 16 });
  }

  return <section className="panel detail schedule-panel">
    <div className="feature-toolbar">
      <button type="button" className="primary-button" disabled={!online || !list?.supported || !canAdd || busy || failed || blocked}
        onClick={add}><CalendarPlus size={17}/>{t('scheduleNew')}</button>
      <button type="button" className="secondary-button" disabled={!online || busy} onClick={reload}>
        <RefreshCw size={15}/>{t('refreshList')}</button>
    </div>
    {failed && <p role="alert" className="feature-error">{t('scheduleError')}</p>}
    {!demo && list?.supported && <p>{t('scheduleExperimental')}</p>}
    {blocked && <div role="status"><p>{t('scheduleBlocked')}</p>
      <button type="button" className="secondary-button" onClick={openJournal}>{t('commandJournal')}</button>
    </div>}
    {!online || list?.supported === false ? <p>{t('scheduleUnavailable')}</p> : !list && !failed ? <p role="status">{t('loading')}</p> : null}
    {list?.supported && list.items.length === 0 && <p>{t('scheduleEmpty')}</p>}
    {list?.supported && !canAdd && <p>{t('scheduleNeedsMap')}</p>}
    <ul className="schedule-list">
      {online && list?.items.map(item => <li key={item.id}>
        <span className="small-icon"><Clock3 size={17}/></span>
        <div><strong dir="ltr">{item.time}</strong>
          <span>{t(item.weekly ? 'scheduleWeekly' : 'scheduleOnce')} · {days.filter((_, i) => item.days[i]).map(t).join(' ')}</span>
          <span>{item.rooms?.map(room => demo ? names.get(room) ?? `#${room}` : `#${room}`).join(' · ') || t('scheduleOther')}</span></div>
        <button type="button" className="settings-switch" role="switch" aria-checked={item.enabled}
          aria-label={`${t(item.enabled ? 'scheduleDisable' : 'scheduleEnable')} ${item.time}`}
          disabled={busy || failed || blocked} onClick={() => void write({ kind: 'toggle', id: item.id, enabled: !item.enabled }, list?.revision)}><span/></button>
        <div className="schedule-row-actions">
          {(demo || item.timingEditable === true) && <button type="button" className="icon-button" aria-label={`${t('scheduleEditTiming')} ${item.time}`}
            disabled={busy || failed || blocked} onClick={() => setTiming({ original: item, time: item.time, days: [...item.days], revision: list?.revision })}><Pencil size={16}/></button>}
          {item.roomTasks && <button type="button" className="icon-button" aria-label={`${t('scheduleEditRooms')} ${item.time}`}
            title={t('scheduleEditRooms')} disabled={busy || failed || blocked || (!demo && typeof snapshot.wetness !== 'number')}
            onClick={() => { if (item.roomTasks) setRoomEdit({ original: item, tasks: item.roomTasks.map(task => ({ ...task })), revision: list?.revision }); }}><SlidersHorizontal size={16}/></button>}
          <button type="button" className="icon-button" aria-label={`${t('scheduleDelete')} ${item.time}`}
            disabled={busy || failed || blocked} onClick={() => { setDeleteId(item.id); setDeleteRevision(list?.revision); }}><Trash2 size={16}/></button>
        </div>
        {item.roomTasks && <details className="schedule-room-summary">
          <summary>{t('scheduleRoomDetails')} · {item.roomTasks.length}</summary>
          <div className="schedule-room-summary-grid">{item.roomTasks.map(task => <div key={task.room}>
            <strong>{demo ? names.get(task.room) ?? `#${task.room}` : `#${task.room}`}</strong>
            <span>{t(modes[task.mode])} · {t('passes')}: {task.passes}{task.mode !== 1 ? ` · ${t(suction[task.suction])}` : ''}{task.mode !== 0 ? ` · ${t('wetness')}: ${task.wetness}/32` : ''}</span>
          </div>)}</div>
        </details>}
      </li>)}
    </ul>
    {draft && <Modal title={t('scheduleNew')} closeLabel={t('close')} close={() => setDraft(undefined)}>
      <form className="schedule-form" onSubmit={event => { event.preventDefault(); void write({ kind: 'add', draft }, draftRevision); }}>
        <div className="schedule-fields">
          <label>{t('scheduleTime')}<input type="time" required value={draft.time}
            onChange={e => setDraft({ ...draft, time: e.target.value })}/></label>
          {demo && <label>{t('scheduleDays')}<select value={String(draft.weekly)}
            onChange={e => setDraft({ ...draft, weekly: e.target.value === 'true' })}>
            <option value="true">{t('scheduleWeekly')}</option><option value="false">{t('scheduleOnce')}</option>
          </select></label>}
        </div>
        <div className="schedule-week" role="group" aria-label={t('scheduleDays')}>
          {days.map((day, index) => <button type="button" className="secondary-button" key={day} aria-pressed={draft.days[index]}
            onClick={() => setDraft({ ...draft, days: draft.days.map((on, i) => i === index ? !on : on) })}>{t(day)}</button>)}
        </div>
        <div className="room-choices" role="group" aria-label={t('rooms')}>
          {rooms.map(room => <button type="button" key={room.id} aria-pressed={draft.rooms.includes(room.id)}
            onClick={() => setDraft({ ...draft, rooms: draft.rooms.includes(room.id) ? draft.rooms.filter(id => id !== room.id) : [...draft.rooms, room.id] })}>
            {names.get(room.id)}</button>)}
        </div>
        <div className="schedule-fields">
          <label>{t('mode')}<select value={draft.mode} onChange={e => setDraft({ ...draft, mode: Number(e.target.value) })}>
            {modes.map((mode, index) => <option key={mode} value={index}>{t(mode)}</option>)}</select></label>
          <label>{t('suction')}<select value={draft.suction} onChange={e => setDraft({ ...draft, suction: Number(e.target.value) })}>
            {suction.map((level, index) => <option key={level} value={index}>{t(level)}</option>)}</select></label>
          <label>{t('passes')}<select value={draft.passes} onChange={e => setDraft({ ...draft, passes: Number(e.target.value) })}>
            {[1, 2, 3].map(n => <option key={n}>{n}</option>)}</select></label>
          <label>{t('wetness')}<input type="number" min="1" max="32" required value={draft.wetness}
            onChange={e => setDraft({ ...draft, wetness: Number(e.target.value) })}/></label>
        </div>
        {failed && <p role="alert" className="feature-error">{t('scheduleError')}</p>}
        {failed && <button type="button" className="secondary-button" onClick={reload}>{t('refreshList')}</button>}
        <button className="primary-button" disabled={busy || failed || !online || !canAdd || draft.floor !== active
          || (!demo && (draft.mapRevision !== revision || draftRevision !== list?.revision)) || !draft.days.some(Boolean) || !draft.rooms.length}>
          {t('saveSetting')}</button>
      </form>
    </Modal>}
    {timing && <Modal title={t('scheduleEditTiming')} closeLabel={t('close')} close={() => setTiming(undefined)}>
      <form className="schedule-form" onSubmit={event => {
        event.preventDefault();
        if (!isClockTime(timing.time) || (timing.original.weekly && !timing.days.some(Boolean))) return;
        void write({ kind: 'editTiming', id: timing.original.id, time: timing.time, days: timing.days }, timing.revision);
      }}>
        <p>{t('scheduleTimingHint')}</p>
        <div className="schedule-fields"><label>{t('scheduleTime')}<input type="time" dir="ltr" required value={timing.time} disabled={busy}
          onChange={e => setTiming({ ...timing, time: e.target.value })}/></label></div>
        {timing.original.weekly && <div className="schedule-week" role="group" aria-label={t('scheduleDays')}>
          {days.map((day, index) => <button type="button" className="secondary-button" key={day} aria-pressed={timing.days[index]} disabled={busy}
            onClick={() => setTiming({ ...timing, days: timing.days.map((on, i) => i === index ? !on : on) })}>{t(day)}</button>)}
        </div>}
        <button className="primary-button" disabled={busy || failed || blocked || !online || (!demo && timing.revision !== list?.revision)
          || !isClockTime(timing.time) || (timing.original.weekly && !timing.days.some(Boolean))
          || (timing.time === timing.original.time && timing.days.every((on, i) => on === timing.original.days[i]))}>{t('saveSetting')}</button>
      </form>
    </Modal>}
    {roomEdit && <Modal title={t('scheduleEditRooms')} closeLabel={t('close')} close={() => setRoomEdit(undefined)}>
      <form className="schedule-form" onSubmit={event => {
        event.preventDefault();
        if ((!demo && typeof snapshot.wetness !== 'number') || !roomEdit.tasks.every(validRoomSettings)
          || JSON.stringify(roomEdit.tasks) === JSON.stringify(roomEdit.original.roomTasks)) return;
        void write({ kind: 'editRooms', id: roomEdit.original.id, tasks: roomEdit.tasks }, roomEdit.revision);
      }}>
        <p>{t('scheduleRoomHint')}</p>
        {roomEdit.tasks.map((task, index) => {
          const update = (value: Partial<ScheduleRoomSettings>) => setRoomEdit(current => current && ({ ...current,
            tasks: current.tasks.map((entry, i) => index === i ? { ...entry, ...value } : entry) }));
          return <fieldset className="schedule-room-editor" key={task.room} disabled={busy}>
            <legend>{t('rooms')} · {demo ? names.get(task.room) ?? `#${task.room}` : `#${task.room}`}</legend>
            <div className="schedule-fields">
              <label>{t('mode')}<select value={task.mode} onChange={e => update({ mode: Number(e.target.value) })}>
                {modes.map((mode, i) => <option key={mode} value={i}>{t(mode)}</option>)}</select></label>
              <label>{t('passes')}<select value={task.passes} onChange={e => update({ passes: Number(e.target.value) })}>
                {[1, 2, 3].map(n => <option key={n} value={n}>{n}</option>)}</select></label>
              {task.mode !== 1 && <label>{t('suction')}<select value={task.suction} onChange={e => update({ suction: Number(e.target.value) })}>
                {suction.map((level, i) => <option key={level} value={i}>{t(level)}</option>)}</select></label>}
              {task.mode !== 0 && <label>{t('wetness')}<input type="number" required min="1" max="32" value={task.wetness}
                onChange={e => update({ wetness: Number(e.target.value) })}/></label>}
            </div>
          </fieldset>;
        })}
        <button className="primary-button" disabled={busy || failed || blocked || !online || (!demo && (roomEdit.revision !== list?.revision || typeof snapshot.wetness !== 'number'))
          || !roomEdit.tasks.every(validRoomSettings) || JSON.stringify(roomEdit.tasks) === JSON.stringify(roomEdit.original.roomTasks)}>{t('saveSetting')}</button>
      </form>
    </Modal>}
    {deleteId != null && <Modal title={t('scheduleDeleteTitle')} closeLabel={t('close')} close={() => setDeleteId(undefined)}>
      <div className="edit-confirm"><p>{t('scheduleDeleteText')}</p>
        {failed && <p role="alert" className="feature-error">{t('scheduleError')}</p>}
        {failed && <button type="button" className="secondary-button" onClick={reload}>{t('refreshList')}</button>}
        <button type="button" className="primary-button cancel-work-confirm" disabled={busy || failed}
          onClick={() => void write({ kind: 'delete', id: deleteId }, deleteRevision)}>{t('scheduleDelete')}</button>
      </div>
    </Modal>}
  </section>;
}
