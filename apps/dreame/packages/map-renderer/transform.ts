import type { Bounds, Point } from '../api-contracts';

export const normalize = (angle: number) => (((Math.round(angle / 90) * 90) % 360) + 360) % 360;

function rotate([x, y]: Point, angle: number): Point {
  switch (normalize(angle)) {
    case 90:
      return [y, -x];
    case 180:
      return [-x, -y];
    case 270:
      return [-y, x];
    default:
      return [x, y];
  }
}

export function mapTransform(bounds: Bounds, angles: number, size: Point, zoom: number, pan: Point, compact = false) {
  const [x0, y0, x1, y1] = bounds;
  const cx = (x1 + x0) / 2;
  const cy = (y1 + y0) / 2;
  const quarterTurn = normalize(angles) % 180 !== 0;
  const width = Math.max(1, x1 - x0);
  const height = Math.max(1, y1 - y0);
  const pad = compact
    ? Math.max(6, Math.min(12, Math.min(...size) * 0.016))
    : Math.max(10, Math.min(24, Math.min(...size) * 0.032));
  const scale = Math.max(
    0.0001,
    Math.min(
      (size[0] - pad * 2) / (quarterTurn ? height : width),
      (size[1] - pad * 2) / (quarterTurn ? width : height),
    ) * zoom,
  );
  const ox = size[0] / 2 + pan[0];
  const oy = size[1] / 2 + pan[1];
  return {
    scale,
    worldToScreen([x, y]: Point): Point {
      const [rx, ry] = rotate([x - cx, y - cy], angles);
      return [ox + rx * scale, oy - ry * scale];
    },
    screenToWorld([x, y]: Point): Point {
      const [rx, ry] = rotate([(x - ox) / scale, (oy - y) / scale], -angles);
      return [rx + cx, ry + cy];
    },
    svg: `translate(${ox} ${oy}) rotate(${angles}) scale(${scale} ${-scale}) translate(${-cx} ${-cy})`,
  };
}

export function orderedBounds(a: Point, b: Point): Bounds {
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
}
