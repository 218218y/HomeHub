import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  Receipt,
  Schedule,
  ScheduleChange,
  ScheduleDraft,
  ScheduleList,
  ScheduleRoomSettings,
  Snapshot,
} from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import { demoMaps } from '../demo';
import type { MapRepository } from '../map-repository';
import { localizedRoom } from '../map/roomNames';
import { validScheduleDraft, validScheduleRoomId } from '../scheduleDraft';
import { useLiveMap } from '../useLiveMap';
import { days, modes, suction } from './choices';
import { changeDemo } from './demoSchedules';

export type SchedulesProps = {
  snapshot: Snapshot;
  demo: boolean;
  t: (key: TextKey) => string;
  load: (signal: AbortSignal) => Promise<ScheduleList>;
  mapRepository: MapRepository;
  save: (change: ScheduleChange, revision: string) => Promise<Receipt | undefined>;
  openJournal: () => void;
};
type TimingEdit = { original: Schedule; time: string; days: boolean[]; revision?: string };
type RoomEdit = { original: Schedule; tasks: ScheduleRoomSettings[]; revision?: string };

/**
 * The robot's schedules and the one open editor. Every write names the revision that its editor was
 * opened on, and one write runs at a time. A write that is not verified closes everything until a new read.
 */
export function useSchedules({ snapshot, demo, t, load, mapRepository, save }: SchedulesProps) {
  const [list, setList] = useState<ScheduleList | undefined>(() => (demo ? { supported: true, items: [] } : undefined));
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<ScheduleDraft>();
  const [draftRevision, setDraftRevision] = useState<string>();
  const [timing, setTiming] = useState<TimingEdit>();
  const [roomEdit, setRoomEdit] = useState<RoomEdit>();
  const [deleteId, setDeleteId] = useState<number>();
  const [deleteRevision, setDeleteRevision] = useState<string>();
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const [failed, setFailed] = useState(false);
  const active = snapshot.activeMap;
  const revision = snapshot.maps.find(item => item.id === active)?.revision;
  const online = snapshot.connection === 'online' && !!snapshot.device;
  const closeEditors = useCallback(() => {
    setDraft(undefined);
    setTiming(undefined);
    setRoomEdit(undefined);
    setDeleteId(undefined);
  }, []);
  useEffect(() => {
    if (demo) return;
    setList(undefined);
    closeEditors();
    if (!online) return;
    const abort = new AbortController();
    setFailed(false);
    load(abort.signal)
      .then(value => {
        if (!Array.isArray(value.items) || (value.supported && typeof value.revision !== 'string'))
          throw new Error('invalid schedules');
        if (!abort.signal.aborted) setList(value);
      })
      .catch(() => {
        if (!abort.signal.aborted) setFailed(true);
      });
    return () => abort.abort();
  }, [load, demo, online, attempt, closeEditors]);
  const floor = useLiveMap(
    mapRepository,
    !demo && online ? snapshot.device?.id : undefined,
    active ?? '',
    revision ?? '',
  );
  const map = demo ? demoMaps[active ?? ''] : floor.current ? floor.map : undefined;
  const rooms = (map?.rooms ?? []).filter(room => validScheduleRoomId(room.id));
  const names = new Map(rooms.map(room => [room.id, localizedRoom(room, demo, t)]));
  const blocked = Boolean(list?.blocked);
  const nameOf = (room: number) => names.get(room) ?? `#${room}`;
  const canAdd =
    (demo || (typeof snapshot.wetness === 'number' && snapshot.freshness?.geometry !== 'stale')) && rooms.length > 0;
  const independent = demo || list?.roomCreationSettings === true;
  const canSaveDraft =
    !!draft &&
    !busy &&
    !failed &&
    !blocked &&
    online &&
    !!list?.supported &&
    canAdd &&
    draft.floor === active &&
    (demo || (draft.mapRevision === revision && !!draftRevision && draftRevision === list?.revision)) &&
    validScheduleDraft(draft, new Set(rooms.map(room => room.id)), independent);
  function reload() {
    if (demo) return;
    closeEditors();
    setList(undefined);
    setAttempt(value => value + 1);
    floor.retry();
  }
  function invalidateWrite() {
    closeEditors();
    setList(undefined);
    setFailed(true);
  }
  async function write(change: ScheduleChange, base: string | undefined) {
    if (
      writing.current ||
      busy ||
      failed ||
      blocked ||
      !online ||
      !list?.supported ||
      (!demo && (!base || base !== list.revision))
    )
      return;
    writing.current = true;
    setBusy(true);
    setFailed(false);
    try {
      if (demo) {
        setList(current => ({ supported: true, items: changeDemo(current?.items ?? [], change) }));
      } else {
        if (!base || (await save(change, base))?.status !== 'verified') {
          invalidateWrite();
          return;
        }
        reload();
      }
      closeEditors();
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
    setDraft({
      floor: active,
      mapRevision: revision ?? '',
      rooms: [],
      time: '09:00',
      days: days.map(() => true),
      weekly: true,
      passes: 1,
      suction: Math.max(
        0,
        suction.findIndex(level => level === (snapshot.suction ?? 'standard')),
      ),
      mode: Math.max(0, modes.indexOf(snapshot.mode === 'sweepThenMop' || !snapshot.mode ? 'both' : snapshot.mode)),
      wetness: snapshot.wetness ?? 16,
    });
  }

  return {
    snapshot,
    demo,
    t,
    list,
    draft,
    setDraft,
    draftRevision,
    timing,
    setTiming,
    roomEdit,
    setRoomEdit,
    deleteId,
    setDeleteId,
    deleteRevision,
    setDeleteRevision,
    busy,
    failed,
    active,
    revision,
    online,
    rooms,
    nameOf,
    blocked,
    canAdd,
    independent,
    canSaveDraft,
    locked: busy || failed || blocked,
    reload,
    write,
    add,
  };
}
export type SchedulesModel = ReturnType<typeof useSchedules>;
