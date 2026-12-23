import type { Bounds, Point } from '../../../packages/api-contracts/index.ts';

// Edge indices refer to world coordinates, not screen direction. The map
// transform projects their handles even when the map is rotated or zoomed.
export type ResizeEdge = 0 | 1 | 2 | 3;
export const resizeEdges: ResizeEdge[] = [0, 1, 2, 3];
export function edgeCenter(bounds: Bounds, edge: ResizeEdge): Point {
  const [x0, y0, x1, y1] = bounds;
  return edge % 2 === 0 ? [bounds[edge], (y0 + y1) / 2] : [(x0 + x1) / 2, bounds[edge]];
}
export function resizeRectangle(
  original: Bounds,
  edge: ResizeEdge,
  delta: Point,
  limits: Bounds,
  minimumSize = 100,
): Bounds {
  if (!validRectangle(original) || !validRectangle(limits)) return original;
  const [axis, far] = edge % 2 === 0 ? ([0, 2] as const) : ([1, 3] as const);
  const opposite = edge < 2 ? far : axis;
  // Never invert the rectangle or move any other edge. Existing small
  // selections may grow but cannot be made smaller by dragging.
  const minimum = Math.min(Math.max(1, minimumSize), original[far] - original[axis]);
  const low = edge < 2 ? limits[axis] : original[opposite] + minimum;
  const high = edge < 2 ? original[opposite] - minimum : limits[far];
  if (low > high || !Number.isFinite(delta[axis]) || delta[axis] === 0) return original;
  const next: Bounds = [...original];
  next[edge] = Math.max(low, Math.min(high, Math.round(original[edge] + delta[axis])));
  return next;
}

function validRectangle(bounds: Bounds): boolean {
  return bounds.every(Number.isFinite) && bounds[0] < bounds[2] && bounds[1] < bounds[3];
}

// Translate in world coordinates. Clamp the translation, not individual edges,
// so reaching the boundary never changes the size of the selected rectangle.
export function moveRectangle(original: Bounds, delta: Point, limits: Bounds): Bounds {
  if (
    !validRectangle(original) ||
    !validRectangle(limits) ||
    !delta.every(Number.isFinite) ||
    (delta[0] === 0 && delta[1] === 0)
  )
    return original;
  const minX = limits[0] - original[0],
    maxX = limits[2] - original[2];
  const minY = limits[1] - original[1],
    maxY = limits[3] - original[3];
  if (minX > maxX || minY > maxY) return original;
  const dx = Math.max(minX, Math.min(maxX, Math.round(delta[0])));
  const dy = Math.max(minY, Math.min(maxY, Math.round(delta[1])));
  if (!dx && !dy) return original;
  return [original[0] + dx, original[1] + dy, original[2] + dx, original[3] + dy];
}

export type RectangleOperation = ResizeEdge | 'move';
export function editRectangle(
  original: Bounds,
  operation: RectangleOperation,
  delta: Point,
  limits: Bounds,
  minimumSize = 100,
): Bounds {
  return operation === 'move'
    ? moveRectangle(original, delta, limits)
    : resizeRectangle(original, operation, delta, limits, minimumSize);
}

// Convert visual arrow directions to world deltas, independent of map rotation,
// zoom and pan. Shift advances five grid steps rather than one.
export function rectangleKeyDelta(
  key: string,
  shift: boolean,
  grid: number,
  scale: number,
  inverse: (point: Point) => Point,
): Point | undefined {
  const direction: Point | undefined =
    key === 'ArrowLeft'
      ? [-1, 0]
      : key === 'ArrowRight'
        ? [1, 0]
        : key === 'ArrowUp'
          ? [0, -1]
          : key === 'ArrowDown'
            ? [0, 1]
            : undefined;
  if (!direction) return undefined;
  const step = Math.max(grid, 1) * (shift ? 5 : 1) * scale;
  const a = inverse([0, 0]),
    b = inverse([direction[0] * step, direction[1] * step]);
  return [Math.round(b[0] - a[0]), Math.round(b[1] - a[1])];
}
