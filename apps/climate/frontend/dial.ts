// Where each target temperature stands on the arc of the dial. No browser globals.

/** The box in which the arc is drawn, and the middle and the radius of the arc in it. */
export const dialBox = { width: 200, height: 156, middle: 100, radius: 88 };
export const coldest = 16;
export const hottest = 30;

/** Two thirds of a ring, clockwise from the coldest target on the left to the hottest on the right. */
const start = 150,
  sweep = 240;

export const isTarget = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= coldest && value <= hottest;

/** How much of the arc lies before the target, from 0 to 1. */
export const targetPart = (target: number) => (target - coldest) / (hottest - coldest);

export function targetPoint(target: number) {
  const angle = ((start + sweep * targetPart(target)) * Math.PI) / 180;
  return {
    x: dialBox.middle + dialBox.radius * Math.cos(angle),
    y: dialBox.middle + dialBox.radius * Math.sin(angle),
  };
}

/** The target in the direction of a point of the box. The opening of the arc belongs to its nearer end. */
export function targetAt(x: number, y: number) {
  const angle = (Math.atan2(y - dialBox.middle, x - dialBox.middle) * 180) / Math.PI;
  const along = (angle - start + 720) % 360;
  if (along > sweep) return along > (sweep + 360) / 2 ? coldest : hottest;
  return coldest + Math.round((along / sweep) * (hottest - coldest));
}

/** A pull never crosses the opening: from one end of the arc the target does not leap to the other. */
export const pulledTarget = (from: number, to: number) => (Math.abs(to - from) > (hottest - coldest) / 2 ? from : to);
