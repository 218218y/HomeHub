import { X } from 'lucide-react';
import type { Bounds, Point } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import { edgeCenter, resizeEdges, type ResizeEdge } from '../exclusionResize';
import type { EditableArea } from './editableAreas';
import { clamp } from './savedView';
import type { MapPointer } from './useMapPointer';

type Place = (point: Point) => Point;
type Props = {
  areas: EditableArea[];
  selected?: EditableArea;
  select: (id: string) => void;
  pointer: MapPointer;
  place: Place;
  size: Point;
  t: (key: TextKey) => string;
};

/** The bounds under the finger while an area is dragged, otherwise its own. */
export const shownBounds = (area: { id: string; bounds: Bounds }, draft: MapPointer['rectangleDraft']): Bounds =>
  draft?.id === area.id ? draft.bounds : area.bounds;

const corners = ([left, bottom, right, top]: Bounds, place: Place) =>
  (
    [
      [left, bottom],
      [right, bottom],
      [right, top],
      [left, top],
    ] as Point[]
  ).map(place);
const polygon = (points: Point[]) => points.map(point => point.join(',')).join(' ');

/** Bodies first, then the handles of the selected area, and the delete buttons above everything. */
export function RectangleControls({ areas, selected, select, pointer, place, size, t }: Props) {
  const points = (area: EditableArea) => corners(shownBounds(area, pointer.rectangleDraft), place);
  return (
    <>
      {areas.map(area => (
        <g
          key={area.id}
          data-area-id={area.id}
          data-area-body={area.id}
          className="rectangle-body"
          role="button"
          tabIndex={0}
          aria-label={area.label}
          aria-pressed={selected?.id === area.id}
          onFocus={() => select(area.id)}
          onKeyDown={event => pointer.onRectangleKey(event, area, 'move')}
        >
          <title>{area.label}</title>
          <polygon points={polygon(points(area))} fill="transparent" />
        </g>
      ))}
      {selected && <Handles key={`handles-${selected.id}`} area={selected} pointer={pointer} place={place} t={t} />}
      {areas
        .filter(area => area.id !== selected?.id)
        .map(area => (
          <DeleteButton key={`delete-${area.id}`} area={area} pointer={pointer} points={points(area)} size={size} />
        ))}
      {selected && (
        <DeleteButton
          key={`delete-${selected.id}`}
          area={selected}
          pointer={pointer}
          points={points(selected)}
          size={size}
        />
      )}
    </>
  );
}

function Handles({ area, pointer, place, t }: Pick<Props, 'pointer' | 'place' | 't'> & { area: EditableArea }) {
  const bounds = shownBounds(area, pointer.rectangleDraft);
  return (
    <g className="rectangle-controls" data-kind={area.kind}>
      <polygon points={polygon(corners(bounds, place))} className="rectangle-outline" pointerEvents="none" />
      {resizeEdges.map(edge => {
        const [x, y] = place(edgeCenter(bounds, edge));
        const [cx, cy] = place(edgeCenter(bounds, ((edge + 2) % 4) as ResizeEdge));
        const horizontal = Math.abs(x - cx) > Math.abs(y - cy);
        const label = t(
          horizontal ? (x < cx ? 'planResizeLeft' : 'planResizeRight') : y < cy ? 'planResizeTop' : 'planResizeBottom',
        );
        return (
          <g
            key={edge}
            data-area-id={area.id}
            data-resize-edge={edge}
            transform={`translate(${x} ${y})`}
            className="rectangle-handle"
            style={{ cursor: horizontal ? 'ew-resize' : 'ns-resize' }}
            role="button"
            tabIndex={0}
            aria-label={label}
            onKeyDown={event => pointer.onRectangleKey(event, area, edge)}
          >
            <title>{label}</title>
            <circle r="11" fill="transparent" />
            <rect
              x={horizontal ? -4 : -9}
              y={horizontal ? -9 : -4}
              width={horizontal ? 8 : 18}
              height={horizontal ? 18 : 8}
              rx="3"
            />
          </g>
        );
      })}
    </g>
  );
}

function DeleteButton(props: { area: EditableArea; pointer: MapPointer; points: Point[]; size: Point }) {
  const { area, pointer, points, size } = props;
  const xs = points.map(point => point[0]);
  const ys = points.map(point => point[1]);
  const right = Math.max(...xs);
  const top = Math.min(...ys);
  // Do not pin a floating delete button for a completely off-screen area.
  if (right < 0 || Math.min(...xs) > size[0] || Math.max(...ys) < 0 || top > size[1]) return null;
  const x = clamp(right + 12, 13, Math.max(13, size[0] - 13));
  const y = clamp(top - 12, 13, Math.max(13, size[1] - 13));
  const remove = () => {
    if (!pointer.held()) area.onRemove();
  };
  return (
    <g className="rectangle-controls" data-kind={area.kind}>
      <g
        data-area-delete={area.id}
        transform={`translate(${x} ${y})`}
        className="rectangle-delete"
        role="button"
        tabIndex={0}
        aria-label={area.removeLabel}
        onPointerDown={event => event.stopPropagation()}
        onPointerUp={event => event.stopPropagation()}
        onClick={event => {
          event.stopPropagation();
          remove();
        }}
        onKeyDown={event => {
          if (!['Enter', ' ', 'Delete', 'Backspace'].includes(event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          remove();
        }}
      >
        <title>{area.removeLabel}</title>
        <circle r="12" />
        <X x={-7} y={-7} size={14} strokeWidth={2.5} />
      </g>
    </g>
  );
}
