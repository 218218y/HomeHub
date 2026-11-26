import { useRef } from 'react';
import type { Room } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { localizedRoom } from './MapView';

type Props = {
  rooms: Room[]; selected: number[]; demo: boolean; disabled?: boolean;
  change: (change: (rooms: number[]) => number[]) => void; t: (key: TextKey) => string;
};

export function RoomSelection({ rooms, selected, demo, disabled, change, t }: Props) {
  const dragging = useRef<number>(null);
  const known = new Map(rooms.map(room => [room.id, room]));
  const ordered = [...selected.map(id => known.get(id)).filter((room): room is Room => Boolean(room)),
    ...rooms.filter(room => !selected.includes(room.id))];
  function move(id: number, target?: number) {
    if (target === undefined || id === target) return;
    change(current => {
      const from = current.indexOf(id), to = current.indexOf(target);
      if (from < 0 || to < 0) return current;
      const next = current.slice();
      next.splice(from, 1);
      next.splice(to, 0, id);
      return next;
    });
  }
  return <div className="room-choices" aria-label={t('rooms')}>
    {ordered.map(room => {
      const position = selected.indexOf(room.id);
      const sortable = position >= 0 && selected.length > 1 && !disabled;
      return <button key={room.id} type="button" aria-pressed={position >= 0} disabled={disabled}
        draggable={sortable} title={sortable ? t('roomOrderHint') : undefined}
        onClick={() => change(current => current.includes(room.id) ? current.filter(id => id !== room.id) : [...current, room.id])}
        onDragStart={event => { dragging.current = room.id; event.dataTransfer.setData('text/plain', String(room.id)); }}
        onDragEnd={() => { dragging.current = null; }}
        onDragOver={event => { if (sortable && dragging.current !== null) event.preventDefault(); }}
        onDrop={event => { if (sortable && dragging.current !== null) { event.preventDefault(); move(dragging.current, room.id); } }}
        onKeyDown={event => {
          if (sortable && event.altKey && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
            event.preventDefault();
            move(room.id, selected[position + (event.key === 'ArrowUp' ? -1 : 1)]);
          }
        }}>
        {position >= 0 && <b aria-hidden="true">{position + 1}</b>}{localizedRoom(room, demo, t)}
      </button>;
    })}
  </div>;
}
