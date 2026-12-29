import { Check } from 'lucide-react';
import type { MapData } from '../../../../packages/api-contracts';

/** A robot that keeps no order for the rooms of its map chooses one by itself. */
const keepsRoomOrder = (map: MapData) => map.rooms.some(room => room.order !== undefined);

/** The mark under the name of a chosen room: its place in the order, or only that it was chosen. */
export function ChosenRoom({ map, chosen, id, y }: { map: MapData; chosen: readonly number[]; id: number; y: number }) {
  const place = chosen.indexOf(id) + 1;
  if (!place) return null;
  return (
    <g transform={`translate(0 ${y})`} className="chosen-room">
      <circle r="8" />
      {keepsRoomOrder(map) ? (
        <text y="3.5" textAnchor="middle">
          {place}
        </text>
      ) : (
        <Check x={-5.5} y={-5.5} size={11} strokeWidth={3} />
      )}
    </g>
  );
}
