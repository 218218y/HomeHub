import { useId, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Check, Copy, Plus, Save, Trash2 } from 'lucide-react';
import type {
  MapData,
  NativeShortcutEdit,
  NativeShortcutStage,
  NativeShortcutTask,
} from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { localizedRoom } from './map/roomNames';
import {
  appendNativeRooms,
  changeNativeMode,
  commonNativeValue,
  duplicateNativeStage,
  nativeModes,
  nativePowers,
  nativeRoomEncodable,
  nativeRoutes,
  nativeStagesValid,
  sameNativeStages,
  type NativeDraft,
} from './nativeShortcutDraft';

type EditorStage = NativeShortcutStage & { editorKey: number };
type Translate = (key: TextKey) => string;
function moved<T extends object>(items: T[], index: number, delta: number): T[] {
  const next = [...items];
  const target = index + delta;
  const [item, other] = [items[index], items[target]];
  if (item && other) [next[index], next[target]] = [other, item];
  return next;
}

function SettingSelect({
  label,
  scope,
  value,
  options,
  disabled,
  mixed,
  onChange,
  t,
}: {
  label: string;
  scope?: string;
  value: string | number;
  options: readonly { value: string | number; label: string }[];
  disabled: boolean;
  mixed?: boolean;
  onChange: (value: string) => void;
  t: Translate;
}) {
  const id = useId();
  // A single native label is the accessible name. Scope individual room
  // labels even while their details panel is collapsed; aria-labelledby would
  // otherwise override the more specific aria-label.
  const fieldLabel = scope ? `${label} · ${scope}` : label;
  return (
    <div className="native-field">
      <label htmlFor={id}>{fieldLabel}</label>
      <select
        id={id}
        value={value}
        disabled={disabled}
        onChange={event => {
          if (event.target.value !== '') onChange(event.target.value);
        }}
      >
        {mixed && (
          <option value="" disabled>
            {t('nativeMixed')}
          </option>
        )}
        {options.map(option => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

function TaskFields({
  rooms,
  disabled,
  update,
  t,
  scope,
}: {
  rooms: NativeShortcutTask[];
  disabled: boolean;
  scope?: string;
  update: (transform: (room: NativeShortcutTask) => NativeShortcutTask) => void;
  t: Translate;
}) {
  const suctionRooms = rooms.filter(room => room.mode !== 'mop');
  const mopRooms = rooms.filter(room => room.mode !== 'sweep');
  const routeRooms = mopRooms.filter(room => room.mode !== 'both');
  const mode = commonNativeValue(rooms, 'mode');
  const passes = commonNativeValue(rooms, 'passes');
  const suction = commonNativeValue(suctionRooms, 'suction');
  const wetness = commonNativeValue(mopRooms, 'wetness');
  const route = commonNativeValue(routeRooms, 'route');
  return (
    <div className="native-room-fields">
      <SettingSelect
        scope={scope}
        label={t('mode')}
        value={mode}
        mixed={mode === ''}
        options={nativeModes.map(value => ({ value, label: t(value) }))}
        disabled={disabled}
        onChange={value => update(room => changeNativeMode(room, value as NativeShortcutTask['mode']))}
        t={t}
      />
      <SettingSelect
        scope={scope}
        label={t('nativePasses')}
        value={passes}
        mixed={passes === ''}
        options={[1, 2, 3].map(value => ({ value, label: `×${value}` }))}
        disabled={disabled}
        onChange={value => update(room => ({ ...room, passes: Number(value) }))}
        t={t}
      />
      {!!suctionRooms.length && (
        <SettingSelect
          scope={scope}
          label={t('suction')}
          value={suction}
          mixed={suction === ''}
          options={nativePowers.map(value => ({ value, label: t(value) }))}
          disabled={disabled}
          onChange={value =>
            update(room => (room.mode === 'mop' ? room : { ...room, suction: value as NativeShortcutTask['suction'] }))
          }
          t={t}
        />
      )}
      {!!mopRooms.length && (
        <SettingSelect
          scope={scope}
          label={t('wetness')}
          value={wetness ?? ''}
          mixed={wetness === '' || wetness === null}
          options={Array.from({ length: 32 }, (_, index) => ({ value: index + 1, label: String(index + 1) }))}
          disabled={disabled}
          onChange={value => update(room => (room.mode === 'sweep' ? room : { ...room, wetness: Number(value) }))}
          t={t}
        />
      )}
      {!!routeRooms.length && (
        <SettingSelect
          scope={scope}
          label={t('nativeRoute')}
          value={route ?? ''}
          mixed={route === '' || route === null}
          options={nativeRoutes.map(value => ({ value, label: t(value) }))}
          disabled={disabled}
          onChange={value =>
            update(room =>
              room.mode === 'sweep' || room.mode === 'both'
                ? room
                : { ...room, route: value as NativeShortcutTask['route'] },
            )
          }
          t={t}
        />
      )}
      {!!mopRooms.length && !routeRooms.length && (
        <div className="native-fixed-field">
          <span>{t('nativeRoute')}</span>
          <strong>{t('nativeCombinedRoute')}</strong>
        </div>
      )}
    </div>
  );
}

function roomSummary(room: NativeShortcutTask, t: Translate) {
  return [
    t(room.mode),
    `×${room.passes}`,
    room.mode !== 'mop' && t(room.suction),
    room.wetness !== null && `${t('wetness')} ${room.wetness}`,
    room.route && t(room.route),
  ]
    .filter(Boolean)
    .join(' · ');
}

export function NativeShortcutEditor({
  initial,
  map,
  disabled,
  writing,
  stale,
  save,
  cancel,
  t,
}: {
  initial: NativeDraft;
  map: MapData;
  disabled: boolean;
  writing: boolean;
  stale: boolean;
  save: (edit: NativeShortcutEdit) => void;
  cancel: () => void;
  t: Translate;
}) {
  const [name, setName] = useState(initial.name);
  const [stages, setStages] = useState<EditorStage[]>(() =>
    initial.stages.map((stage, editorKey) => ({ ...stage, editorKey })),
  );
  const nextKey = useRef(initial.stages.length);
  const rename = initial.kind === 'rename';
  const editName = initial.kind !== 'content';
  const rooms = map.rooms.filter(room => room.id >= 1 && room.id <= 63);
  const roomIds = rooms.map(room => room.id);
  const mapMatches = initial.mapId === map.id && initial.mapRevision === map.revision;
  const validName = !!name.trim() && [...name.trim()].length <= 100 && !/[\u0000-\u001f\u007f-\u009f]/.test(name);
  const payload = stages.map(({ editorKey: _key, ...stage }) => stage);
  const validStages = nativeStagesValid(payload, initial.stages, roomIds);
  const dirty =
    initial.kind === 'create' || (rename ? name.trim() !== initial.name : !sameNativeStages(payload, initial.stages));
  const ready = !disabled && !stale && mapMatches && dirty && (!editName || validName) && (rename || validStages);
  const locked = disabled || stale || !mapMatches;
  const replace = (index: number, next: NativeShortcutStage) =>
    setStages(old => old.map((stage, i) => (i === index ? { ...next, editorKey: stage.editorKey } : stage)));
  const add = (stage: NativeShortcutStage, after = stages.length - 1) => {
    const editorKey = nextKey.current++;
    setStages(old => [...old.slice(0, after + 1), { ...stage, editorKey }, ...old.slice(after + 1)]);
  };
  const roomName = (id: number) => {
    const room = rooms.find(item => item.id === id);
    return room ? localizedRoom(room, false, t) : `#${id}`;
  };
  function submit() {
    if (!ready) return;
    const mapScope = { mapId: initial.mapId, mapRevision: initial.mapRevision };
    if (initial.kind === 'create' && initial.catalogueRevision)
      save({
        operation: 'create',
        ...mapScope,
        catalogueRevision: initial.catalogueRevision,
        name: name.trim(),
        stages: payload,
      });
    else if (initial.detail) {
      const target = { ...mapScope, id: initial.detail.shortcut.id, revision: initial.detail.revision };
      if (rename) save({ operation: 'rename', ...target, name: name.trim() });
      else save({ operation: 'content', ...target, stages: payload });
    }
  }
  return (
    <section className="native-editor">
      <header className="native-editor-header">
        <div>
          <h3>{t(rename ? 'nativeRename' : initial.kind === 'create' ? 'nativeCreate' : 'nativeEdit')}</h3>
          <small dir="auto">
            {map.name}
            {initial.kind !== 'create' && ` · ${initial.name}`}
          </small>
        </div>
        {!rename && (
          <span className="native-stage-count">
            <bdi dir="ltr">{stages.length} / 6</bdi> {t('nativeStages')}
          </span>
        )}
      </header>
      {editName && (
        <label className="native-field native-name-field">
          <span>{t('nativeName')}</span>
          <input
            aria-label={t('nativeName')}
            dir="auto"
            value={name}
            maxLength={100}
            disabled={locked}
            onChange={event => setName(event.target.value)}
          />
        </label>
      )}
      {!rename &&
        stages.map((stage, index) => (
          <section key={stage.editorKey} className="native-editor-stage">
            <header>
              <span className="native-stage-number">{index + 1}</span>
              <div className="native-stage-heading">
                <strong>
                  {t('nativeStage')} {index + 1}
                </strong>
                <small>
                  {stage.rooms[0]?.roomId === -1
                    ? t('all')
                    : stage.rooms.length
                      ? `${stage.rooms.length} · ${t('nativeSelectedRooms')}`
                      : t('nativePickRooms')}
                </small>
              </div>
              <span className="native-stage-actions">
                <button
                  type="button"
                  className="icon-button"
                  title={t('nativeUp')}
                  aria-label={`${t('nativeUp')} ${t('nativeStage')} ${index + 1}`}
                  disabled={locked || index === 0}
                  onClick={() => setStages(old => moved(old, index, -1))}
                >
                  <ArrowUp size={16} />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  title={t('nativeDown')}
                  aria-label={`${t('nativeDown')} ${t('nativeStage')} ${index + 1}`}
                  disabled={locked || index === stages.length - 1}
                  onClick={() => setStages(old => moved(old, index, 1))}
                >
                  <ArrowDown size={16} />
                </button>
                <button
                  type="button"
                  className="secondary-button native-duplicate-stage"
                  title={t('nativeDuplicateStage')}
                  aria-label={`${t('nativeDuplicateStage')} ${index + 1}`}
                  disabled={
                    locked ||
                    stages.length >= 6 ||
                    stage.rooms[0]?.roomId === -1 ||
                    !stage.rooms.length ||
                    !stage.rooms.every(nativeRoomEncodable)
                  }
                  onClick={() => add(duplicateNativeStage(stage), index)}
                >
                  <Copy size={16} />
                  {t('nativeDuplicateStage')}
                </button>
                <button
                  type="button"
                  className="icon-button"
                  title={t('nativeRemoveStage')}
                  aria-label={`${t('nativeRemoveStage')} ${index + 1}`}
                  disabled={locked || stages.length === 1}
                  onClick={() => setStages(old => old.filter((_, i) => i !== index))}
                >
                  <Trash2 size={16} />
                </button>
              </span>
            </header>
            {stage.rooms[0]?.roomId !== -1 && (
              <>
                <div className="native-room-heading">
                  <span>{t('nativePickRooms')}</span>
                  <div className="native-room-quick">
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={locked || !roomIds.some(id => !stage.rooms.some(room => room.roomId === id))}
                      onClick={() => replace(index, { ...stage, rooms: appendNativeRooms(stage.rooms, roomIds) })}
                    >
                      {t('nativeSelectAll')}
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={locked || !stage.rooms.length}
                      onClick={() => replace(index, { ...stage, rooms: [] })}
                    >
                      {t('nativeClearRooms')}
                    </button>
                  </div>
                </div>
                <div className="native-room-picks" role="group" aria-label={t('nativePickRooms')}>
                  {rooms.map(room => {
                    const order = stage.rooms.findIndex(task => task.roomId === room.id);
                    const chosen = order >= 0;
                    return (
                      <button
                        type="button"
                        key={room.id}
                        className="secondary-button"
                        aria-pressed={chosen}
                        aria-label={roomName(room.id)}
                        disabled={locked}
                        onClick={() =>
                          replace(index, {
                            ...stage,
                            rooms: chosen
                              ? stage.rooms.filter(task => task.roomId !== room.id)
                              : appendNativeRooms(stage.rooms, [room.id]),
                          })
                        }
                      >
                        <span className="native-room-mark" aria-hidden="true">
                          {chosen ? order + 1 : <Plus size={13} />}
                        </span>
                        <span dir="auto">{roomName(room.id)}</span>
                        {chosen && <Check size={14} aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>
              </>
            )}
            {!!stage.rooms.length && (
              <div className="native-stage-settings">
                <div className="native-stage-settings-heading">
                  <strong>{t('nativeStageSettings')}</strong>
                  {stage.rooms.length > 1 && <small>{t('nativeBulkHelp')}</small>}
                </div>
                <TaskFields
                  rooms={stage.rooms}
                  disabled={locked}
                  update={transform => replace(index, { ...stage, rooms: stage.rooms.map(transform) })}
                  t={t}
                />
              </div>
            )}
            {stage.rooms.length > 1 && (
              <details className="native-room-customize">
                <summary>
                  {t('nativeCustomizeRooms')} <span>{stage.rooms.length}</span>
                </summary>
                {stage.rooms.map((task, roomIndex) => (
                  <div className="native-room-editor" key={task.roomId}>
                    <header>
                      <div className="native-stage-heading">
                        <strong dir="auto">
                          {roomIndex + 1}. {roomName(task.roomId)}
                        </strong>
                        <small>{roomSummary(task, t)}</small>
                      </div>
                      <span className="native-stage-actions">
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`${t('nativeUp')} #${task.roomId}`}
                          disabled={locked || roomIndex === 0}
                          onClick={() => replace(index, { ...stage, rooms: moved(stage.rooms, roomIndex, -1) })}
                        >
                          <ArrowUp size={14} />
                        </button>
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`${t('nativeDown')} #${task.roomId}`}
                          disabled={locked || roomIndex === stage.rooms.length - 1}
                          onClick={() => replace(index, { ...stage, rooms: moved(stage.rooms, roomIndex, 1) })}
                        >
                          <ArrowDown size={14} />
                        </button>
                      </span>
                    </header>
                    <TaskFields
                      rooms={[task]}
                      scope={roomName(task.roomId)}
                      disabled={locked}
                      update={transform =>
                        replace(index, {
                          ...stage,
                          rooms: stage.rooms.map(room => (room.roomId === task.roomId ? transform(room) : room)),
                        })
                      }
                      t={t}
                    />
                  </div>
                ))}
              </details>
            )}
          </section>
        ))}
      {!rename && (
        <button
          type="button"
          className="secondary-button native-add-stage"
          disabled={locked || stages.length >= 6}
          onClick={() => add({ rooms: [] })}
        >
          <Plus size={17} />
          {t('nativeAddStage')}
        </button>
      )}
      {(!mapMatches || stale) && (
        <p role="alert" className="dialog-error">
          {t('nativeDraftStale')}
        </p>
      )}
      {!rename && !validStages && stages.every(stage => stage.rooms.length > 0) && (
        <p role="alert" className="dialog-error">
          {t('nativeInvalidStages')}
        </p>
      )}
      <footer className="native-editor-footer">
        <p className="info-copy">{t('nativeSaveHelp')}</p>
        <button type="button" className="secondary-button" onClick={cancel} disabled={writing}>
          {t('nativeCancelEdit')}
        </button>
        <button type="button" className="primary-button" disabled={!ready} onClick={submit}>
          <Save size={17} />
          {t('nativeSave')}
        </button>
      </footer>
    </section>
  );
}
