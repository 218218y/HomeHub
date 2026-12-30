import { memo } from 'react';
import type { MapData } from '../../../../packages/api-contracts';

/** `job`: the stronger colour of a room that the robot cleans now, beside rooms that lost theirs. */
type RoomColours = [fill: string, outline: string, job: string];
const palette: [RoomColours, ...RoomColours[]] = [
  ['#c3dfd1', '#93bba9', '#8fd0ae'],
  ['#c5dce7', '#a3bfcb', '#8ec5e2'],
  ['#e1d6eb', '#c5b3d7', '#c6abe2'],
  ['#dce6c6', '#b8c8a7', '#bfda8c'],
  ['#edddc4', '#cbb99b', '#f0c988'],
  ['#dae3dd', '#b8c7bd', '#a3d3c4'],
  ['#d1e4e6', '#a6c3c7', '#8dd4da'],
];
const colorFor = (id: number) => palette[(((id - 1) % palette.length) + palette.length) % palette.length] ?? palette[0];

/** The floor itself: rooms, carpets and restrictions, in the map's own coordinates. */
export const BaseMap = memo(function BaseMap({
  map,
  selected,
  focused,
  demo,
  roomNames,
  rooms,
  toggleRoom,
}: {
  map: MapData;
  selected: number[];
  focused?: number[];
  demo: boolean;
  roomNames?: Map<number, string>;
  rooms?: number[];
  toggleRoom: (id: number) => void;
}) {
  return (
    <>
      {map.shapes.map(({ id, d }) => {
        const [fill, stroke, job] = colorFor(id);
        const picked = selected.includes(id);
        const state = id && focused ? (focused.includes(id) ? 'active' : 'muted') : undefined;
        const outline = picked ? '#4680b2' : state === 'muted' ? '#c6ccd4' : stroke;
        const roomName = roomNames?.get(id);
        return (
          <path
            data-room-shape={id}
            key={id}
            d={d}
            fill={id ? (state === 'active' ? job : fill) : '#aebcb5'}
            stroke={id && demo ? outline : undefined}
            strokeWidth={picked ? 2 : 1.5}
            vectorEffect="non-scaling-stroke"
            data-selected={picked || undefined}
            data-room-state={state}
            role={roomName ? 'button' : undefined}
            tabIndex={roomName ? 0 : undefined}
            aria-label={roomName}
            aria-pressed={roomName ? rooms?.includes(id) : undefined}
            onClick={
              roomName
                ? event => {
                    if (event.detail === 0) toggleRoom(id);
                  }
                : undefined
            }
            onKeyDown={
              roomName
                ? event => {
                    if (event.key !== 'Enter' && event.key !== ' ') return;
                    event.preventDefault();
                    if (!event.repeat) toggleRoom(id);
                  }
                : undefined
            }
            className="room-shape"
          />
        );
      })}
      {demo && map.id === 'main' && (
        <g className="furniture" fill="none" strokeWidth="2.5" pointerEvents="none">
          <rect x="121" y="184" width="33" height="113" rx="9" />
          <path d="M130 187V293 M130 223H154 M130 260H154" />
          <rect x="212" y="257" width="108" height="34" rx="6" />
          <path d="M254 259V289 M284 259V289" />
          <rect x="526" y="240" width="99" height="18" rx="3" />
          <path d="M601 242V255 M570 242V255" />
          <rect x="578" y="61" width="112" height="77" rx="7" />
          <path d="M578 109H690 M590 113H626V131H590Z M641 113H677V131H641Z" />
          <rect x="124" y="491" width="70" height="48" rx="17" />
          <path d="M138 487V477H181V487" />
          <rect x="687" y="484" width="52" height="32" rx="4" />
          <rect x="713" y="230" width="28" height="39" rx="8" />
        </g>
      )}
      <g pointerEvents="none">
        {map.furniture?.map((corners, index) => (
          <polygon key={index} points={corners.map(([x, y]) => `${x},${y}`).join(' ')} className="map-furniture" />
        ))}
        {map.ramps?.map(({ bounds: [x, y, x1, y1] }, index) => (
          <rect key={index} x={x} y={y} width={x1 - x} height={y1 - y} className="map-ramp" />
        ))}
        {map.thresholds?.map(([x1, y1, x2, y2], index) => (
          <line key={index} x1={x1} y1={y1} x2={x2} y2={y2} className="map-threshold" />
        ))}
        {map.impassableThresholds?.map(([x1, y1, x2, y2], index) => (
          <line key={index} x1={x1} y1={y1} x2={x2} y2={y2} className="map-threshold map-impassable" />
        ))}
        {map.carpet.map(([x, y, x1, y1], i) => (
          <rect key={i} x={x} y={y} width={x1 - x} height={y1 - y} className="carpet" />
        ))}
        {map.noGo.map(([x, y, x1, y1], i) => (
          <rect key={i} x={x} y={y} width={x1 - x} height={y1 - y} className="no-go" />
        ))}
        {map.noMop?.map(([x, y, x1, y1], i) => (
          <rect key={i} x={x} y={y} width={x1 - x} height={y1 - y} className="no-mop" />
        ))}
        {map.walls.map(([x1, y1, x2, y2], i) => (
          <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} className="virtual-wall" />
        ))}
      </g>
    </>
  );
});
