import { memo } from 'react';
import { FurnitureLayer } from './FurnitureLayer';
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
  showFurniture,
  selected,
  focused,
  demo,
  roomNames,
  rooms,
  toggleRoom,
}: {
  map: MapData;
  showFurniture: boolean;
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
      <g pointerEvents="none">
        {showFurniture && !!map.furnitureItems?.length && <FurnitureLayer items={map.furnitureItems} />}
        {map.ramps?.map(({ bounds: [x, y, x1, y1], angle }, index) => (
          <g key={index}>
            <rect x={x} y={y} width={x1 - x} height={y1 - y} className="map-ramp" />
            <line
              x1={-Math.min(x1 - x, y1 - y) * 0.37}
              y1={0}
              x2={Math.min(x1 - x, y1 - y) * 0.37}
              y2={0}
              transform={`translate(${(x + x1) / 2} ${(y + y1) / 2}) rotate(${angle})`}
              stroke="#3c658a"
              vectorEffect="non-scaling-stroke"
              strokeWidth={2}
              strokeLinecap="round"
            />
          </g>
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
        {map.carpetEllipses?.map(([cx, cy, w, h], i) => (
          <ellipse className="saved-carpet" key={i} cx={cx} cy={cy} rx={w / 2} ry={h / 2} />
        ))}
        {map.savedCarpet?.map(([x, y, x1, y1], i) => (
          <rect key={i} x={x} y={y} width={x1 - x} height={y1 - y} className="saved-carpet" />
        ))}
        {map.ignoredCarpet?.map(([x, y, x1, y1], i) => (
          <rect key={i} x={x} y={y} width={x1 - x} height={y1 - y} className="ignored-carpet" />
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
