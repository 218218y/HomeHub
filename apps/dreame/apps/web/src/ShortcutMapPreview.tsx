import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Bounds, MapData, Point } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { mapTransform } from '../../../packages/map-renderer/transform';
import { useFurnitureLayer } from './map/useFurnitureLayer';
import { BaseMap } from './map/BaseMap';
import { ChosenRoom } from './map/ChosenRoom';
import { localizedRoom } from './map/roomNames';
import { savedMapAngle } from './map/savedView';

const ignore = () => undefined;

/**
 * A read-only map for the shortcut stages. It draws the floor the way the main
 * map does: the viewer's saved angle, the same room colours, and every room's
 * name. The rooms of the stage are highlighted and marked like chosen rooms.
 */
export function ShortcutMapPreview({
  map,
  deviceId,
  rooms: targets,
  exclusion,
  t,
}: {
  map?: MapData;
  deviceId: string;
  rooms: readonly number[];
  exclusion?: Bounds;
  t: (key: TextKey) => string;
}) {
  const rooms = targets[0] === -1 ? [] : targets;
  const stage = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Point>();
  useLayoutEffect(() => {
    const element = stage.current;
    if (!element) return;
    const measure = (width: number, height: number) =>
      setSize(previous =>
        !(width > 0 && height > 0)
          ? undefined
          : previous?.[0] === width && previous[1] === height
            ? previous
            : [width, height],
      );
    const box = element.getBoundingClientRect();
    measure(box.width, box.height);
    const observer = new ResizeObserver(
      ([entry]) => entry && measure(entry.contentRect.width, entry.contentRect.height),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [map]);

  const furniture = useFurnitureLayer(deviceId, map?.id);
  const angle = map ? savedMapAngle(map, deviceId) : 0;
  const bounds = map ? (map.contentBounds ?? map.bounds) : undefined;
  const transform = useMemo(
    () => (bounds && size ? mapTransform(bounds, angle, size, 1, [0, 0], true) : undefined),
    [bounds, angle, size],
  );
  if (!map || !bounds) {
    return (
      <div className="shortcut-map-preview shortcut-map-preview-empty">
        <span>{t('nativeMapPreviewUnavailable')}</span>
      </div>
    );
  }
  const [x0, y0, x1, y1] = bounds;
  const quarterTurn = angle % 180 !== 0;
  const aspect = quarterTurn
    ? Math.max(1, y1 - y0) / Math.max(1, x1 - x0)
    : Math.max(1, x1 - x0) / Math.max(1, y1 - y0);
  const dock = map.dock;
  return (
    <div className="shortcut-map-preview" ref={stage} style={{ aspectRatio: aspect }} aria-hidden="true">
      {size && transform && (
        <svg viewBox={`0 0 ${size[0]} ${size[1]}`} width={size[0]} height={size[1]}>
          <g transform={transform.svg}>
            <BaseMap
              showFurniture={furniture.visible}
              map={map}
              selected={rooms as number[]}
              focused={rooms.length ? (rooms as number[]) : undefined}
              demo={false}
              toggleRoom={ignore}
            />
            {exclusion && (
              <rect
                className="native-zone-preview"
                x={exclusion[0]}
                y={exclusion[1]}
                width={exclusion[2] - exclusion[0]}
                height={exclusion[3] - exclusion[1]}
              />
            )}
          </g>
          <g pointerEvents="none">
            {map.rooms.map(room => {
              const [x, y] = transform.worldToScreen(room.center);
              return (
                <g
                  key={room.id}
                  transform={`translate(${x} ${y})`}
                  className="room-label"
                  data-muted={(rooms.length > 0 && !rooms.includes(room.id)) || undefined}
                >
                  <text
                    className="room-name"
                    textAnchor="middle"
                    dominantBaseline="central"
                    direction={/^[^\p{L}]*[\u0590-\u08FF]/u.test(localizedRoom(room, false, t)) ? 'rtl' : 'ltr'}
                    unicodeBidi="plaintext"
                  >
                    {localizedRoom(room, false, t)}
                  </text>
                  <ChosenRoom map={map} chosen={rooms} id={room.id} y={15} />
                </g>
              );
            })}
            {dock && (
              <g
                transform={`translate(${transform.worldToScreen([dock.x, dock.y]).join(' ')}) rotate(${angle + 90 - dock.angle})`}
                className="dock-marker"
              >
                <rect x="-13" y="-5" width="26" height="13" rx="4" />
                <path d="M-4 3H4" />
              </g>
            )}
          </g>
        </svg>
      )}
    </div>
  );
}
