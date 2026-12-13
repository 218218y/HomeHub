import type { Bounds, Point } from '../../../packages/api-contracts/index.ts';

// Edge indices refer to world coordinates, not screen direction. The map
// transform projects their handles even when the map is rotated or zoomed.
export type ResizeEdge = 0 | 1 | 2 | 3;
export const resizeEdges: ResizeEdge[] = [0, 1, 2, 3];
export function edgeCenter(bounds: Bounds, edge: ResizeEdge): Point {
  const [x0,y0,x1,y1] = bounds;
  return edge % 2 === 0 ? [bounds[edge], (y0+y1)/2] : [(x0+x1)/2, bounds[edge]];
}
export function resizeExclusion(original: Bounds, edge: ResizeEdge, delta: Point, limits: Bounds): Bounds {
  const opposite = (edge + 2) % 4;
  const axis = edge % 2;
  // Never invert the rectangle or move any other edge. Existing small
  // selections may grow but cannot be made smaller by dragging.
  const minimum = Math.min(100, original[axis+2] - original[axis]);
  const low = edge < 2 ? limits[axis] : original[opposite] + minimum;
  const high = edge < 2 ? original[opposite] - minimum : limits[axis+2];
  if (low > high || !Number.isFinite(delta[axis]) || delta[axis] === 0) return original;
  const next: Bounds = [...original];
  next[edge] = Math.max(low, Math.min(high, Math.round(original[edge] + delta[axis])));
  return next;
}
