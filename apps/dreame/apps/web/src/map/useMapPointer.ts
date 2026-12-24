import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboard,
  type PointerEvent as ReactPointer,
  type RefObject,
} from 'react';
import type { Bounds, MapData, Point } from '../../../../packages/api-contracts';
import { orderedBounds, type mapTransform } from '../../../../packages/map-renderer/transform';
import { editRectangle, rectangleKeyDelta, resizeEdges, type RectangleOperation } from '../exclusionResize';
import type { EditableArea } from './editableAreas';
import { clamp, panOffset, scaledView, type View } from './savedView';

type RectangleGesture = {
  id: string;
  operation: RectangleOperation;
  original: Bounds;
  limits: Bounds;
  minimumSize: number;
  startWorld: Point;
};
type Drag = { start: Point; world: Point; offset: Point; room?: number; id: number; rectangle?: RectangleGesture };
type Pinch = { center: Point; span: number; initial: View; latest: View };

type Input = {
  surface: RefObject<SVGSVGElement | null>;
  map?: MapData;
  view: View;
  update: (view: View, persist?: boolean) => void;
  touched: () => void;
  size: Point;
  /** The drawing waits for the saved view, so there is no surface yet. */
  viewPending: boolean;
  transform: ReturnType<typeof mapTransform>;
  areas: EditableArea[];
  selectArea: (id: string) => void;
  /** A gesture belongs to one map, one scope and one tool; when this changes, it ends without a result. */
  context: string;
  mapKey: string;
  drawing: boolean;
  drawsLine: boolean;
  /** Two taps, or a drag, mark the area; otherwise a tap means what `onTap` says. */
  markArea?: (bounds: Bounds) => void;
  onDraw: (bounds: Bounds) => void;
  picking: boolean;
  onPick: (point: Point, room: number | undefined) => void;
  onTap: (room: number) => void;
};

const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const hasArea = (shape: Bounds) => shape[2] > shape[0] && shape[3] > shape[1];
const sameBounds = (a: Bounds, b: Bounds) => a.every((value, index) => value === b[index]);

/** Mouse, touch, wheel and keyboard on the map: moving, zooming, drawing, and editing rectangles. */
export function useMapPointer(input: Input) {
  const { surface, map, view, update, size, viewPending, transform, areas, context, mapKey, drawing } = input;
  const inverse = transform.screenToWorld;
  const [draft, setDraft] = useState<Bounds>();
  const [rectangleDraft, setRectangleDraft] = useState<{ id: string; bounds: Bounds }>();
  const [markAnchor, setMarkAnchor] = useState<Point>();
  const drag = useRef<Drag>(null);
  const touches = useRef(new Map<number, Point>());
  const pinch = useRef<Pinch>(null);

  function dropDrafts() {
    setDraft(undefined);
    setRectangleDraft(undefined);
  }
  useEffect(() => {
    setDraft(undefined);
    drag.current = null;
    touches.current.clear();
    pinch.current = null;
  }, [mapKey, map?.revision]);
  useLayoutEffect(() => {
    drag.current = null;
    touches.current.clear();
    pinch.current = null;
    dropDrafts();
    setMarkAnchor(undefined);
  }, [context]);
  // View changes from toolbar/remote preferences invalidate a pointer edit;
  // never commit a delta calculated in two different coordinate systems.
  useLayoutEffect(() => {
    if (drag.current?.rectangle) {
      drag.current = null;
      setRectangleDraft(undefined);
    }
  }, [transform]);

  function zoomAt(next: number, anchor: Point) {
    update(scaledView(view, next, anchor, anchor, size));
  }
  useEffect(() => {
    const svg = surface.current;
    if (!svg) return;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (drag.current?.rectangle) return;
      const rect = svg.getBoundingClientRect();
      const pace = event.deltaMode === 1 ? 0.035 : event.deltaMode === 2 ? 0.35 : 0.0015;
      zoomAt(view.zoom * Math.exp(-event.deltaY * pace), [event.clientX - rect.left, event.clientY - rect.top]);
    };
    svg.addEventListener('wheel', handleWheel, { passive: false });
    return () => svg.removeEventListener('wheel', handleWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- zoomAt is derived from these on every render.
  }, [map, view, size, viewPending]);

  function cursor(event: ReactPointer): Point {
    const rect = surface.current!.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  }
  function bounded(point: Point): Point {
    const [x0, y0, x1, y1] = map!.bounds;
    return [clamp(point[0], x0, x1), clamp(point[1], y0, y1)];
  }
  const shapeOf = (start: Point, end: Point): Bounds =>
    input.drawsLine ? [...start, ...end] : orderedBounds(start, end);
  function dragged({ operation, original, limits, minimumSize, startWorld }: RectangleGesture, to: Point) {
    const world = inverse(to);
    return editRectangle(
      original,
      operation,
      [world[0] - startWorld[0], world[1] - startWorld[1]],
      limits,
      minimumSize,
    );
  }
  /** The middle of two fingers and the distance between them. */
  function touchGeometry() {
    const [a, b, ...others] = touches.current.values();
    if (!a || !b || others.length) return;
    return { center: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] as Point, span: Math.max(1, distance(a, b)) };
  }
  function finishTouch(id: number) {
    if (!touches.current.delete(id) || !pinch.current) return false;
    update(pinch.current.latest);
    pinch.current = null;
    return true;
  }

  function onPointerDown(event: ReactPointer<SVGSVGElement>) {
    if (event.button !== 0) return;
    input.touched();
    const start = cursor(event);
    if (event.pointerType === 'touch') {
      if (touches.current.size >= 2) return;
      touches.current.set(event.pointerId, start);
      const touch = touchGeometry();
      if (touch) {
        pinch.current = { ...touch, initial: view, latest: view };
        drag.current = null;
        dropDrafts();
        event.currentTarget.setPointerCapture(event.pointerId);
        return;
      }
    }
    if (!event.isPrimary) return;
    const target = event.target as SVGElement;
    const closest = (name: string) => target.closest(`[${name}]`)?.getAttribute(name);
    const handle = closest('data-resize-edge');
    const area = areas.find(item => item.id === closest('data-area-id'));
    drag.current = {
      start,
      world: bounded(inverse(start)),
      offset: view.offset,
      room: Number(closest('data-room-shape')),
      id: event.pointerId,
      rectangle: area && {
        id: area.id,
        operation: resizeEdges.find(edge => String(edge) === handle) ?? 'move',
        original: area.bounds,
        limits: area.limits,
        minimumSize: area.minimumSize,
        startWorld: inverse(start),
      },
    };
    if (area) {
      event.preventDefault();
      input.selectArea(area.id);
      target.closest<SVGElement>('[tabindex]')?.focus({ preventScroll: true });
    }
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onPointerMove(event: ReactPointer<SVGSVGElement>) {
    if (touches.current.has(event.pointerId)) {
      touches.current.set(event.pointerId, cursor(event));
      const gesture = pinch.current;
      const touch = touchGeometry();
      if (gesture && touch) {
        const zoom = (gesture.initial.zoom * touch.span) / gesture.span;
        gesture.latest = scaledView(gesture.initial, zoom, gesture.center, touch.center, size);
        update(gesture.latest, false);
        return;
      }
    }
    const current = drag.current;
    if (current?.id !== event.pointerId) return;
    const next = cursor(event);
    if (current.rectangle) setRectangleDraft({ id: current.rectangle.id, bounds: dragged(current.rectangle, next) });
    else if (drawing) setDraft(shapeOf(current.world, bounded(inverse(next))));
    else if (distance(next, current.start) > (input.picking ? 5 : 3))
      update({ ...view, offset: panOffset(current.start, next, current.offset, size) }, false);
  }

  function finishRectangle(gesture: RectangleGesture, next: Point) {
    // The area may have changed by another way while it was held.
    const area = areas.find(
      item =>
        item.id === gesture.id && sameBounds(item.bounds, gesture.original) && sameBounds(item.limits, gesture.limits),
    );
    const result = dragged(gesture, next);
    if (area && !sameBounds(result, gesture.original)) area.onChange(result);
  }
  function finishMark(current: Drag, next: Point, moved: number) {
    const point = bounded(inverse(next));
    if (moved <= 8 && !markAnchor) {
      setMarkAnchor(point);
      return;
    }
    const shape = shapeOf(moved > 8 ? current.world : markAnchor!, point);
    if (!hasArea(shape)) return;
    setMarkAnchor(undefined);
    input.markArea?.(shape);
  }
  function onPointerUp(event: ReactPointer<SVGSVGElement>) {
    if (finishTouch(event.pointerId)) return;
    const current = drag.current;
    if (current?.id !== event.pointerId) return;
    drag.current = null;
    dropDrafts();
    const next = cursor(event);
    const moved = distance(next, current.start);
    if (current.rectangle) {
      if (moved >= 2) finishRectangle(current.rectangle, next);
    } else if (input.markArea) finishMark(current, next, moved);
    else if (drawing && moved > 8) {
      const shape = shapeOf(current.world, bounded(inverse(next)));
      if (input.drawsLine || hasArea(shape)) input.onDraw(shape);
    } else if (!drawing && moved > 5) update({ ...view, offset: panOffset(current.start, next, current.offset, size) });
    else if (!drawing && input.picking) input.onPick(inverse(next).map(Math.round) as Point, current.room);
    else if (moved <= 5 && current.room) input.onTap(current.room);
  }

  return {
    draft,
    rectangleDraft,
    markAnchor,
    zoomAt,
    /** A pointer holds the map, so a rectangle does not change by another way. */
    held: () => drag.current !== null,
    onRectangleKey(event: ReactKeyboard<SVGGElement>, area: EditableArea, operation: RectangleOperation) {
      if (drag.current) return;
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        event.stopPropagation();
        area.onRemove();
        return;
      }
      const delta = rectangleKeyDelta(event.key, event.shiftKey, map?.gridSize ?? 50, transform.scale, inverse);
      if (!delta) return;
      event.preventDefault();
      event.stopPropagation();
      const next = editRectangle(area.bounds, operation, delta, area.limits, area.minimumSize);
      if (!sameBounds(next, area.bounds)) area.onChange(next);
    },
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel(event: ReactPointer<SVGSVGElement>) {
        if (finishTouch(event.pointerId) || drag.current?.id === event.pointerId) {
          drag.current = null;
          dropDrafts();
        }
      },
      onLostPointerCapture(event: ReactPointer<SVGSVGElement>) {
        if (drag.current?.id !== event.pointerId) return;
        drag.current = null;
        touches.current.delete(event.pointerId);
        dropDrafts();
      },
    },
  };
}

export type MapPointer = ReturnType<typeof useMapPointer>;
