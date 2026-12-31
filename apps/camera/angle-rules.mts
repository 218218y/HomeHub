// What the page and the server both know of a saved angle.

/** Where a motor camera looks, as a part of its range in each direction. */
export interface Angle {
  angle: number;
  elevation: number;
}
export interface SavedAngle extends Angle {
  id: string;
  name: string;
  /** When its picture was taken, once it has one. */
  picture?: number;
}

export const angleLimit = 64;
/** In bytes, as the camera counts them. */
export const nameLimit = 48;

const part = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
export const validAngle = (value: unknown): value is Angle => {
  const { angle, elevation } = (value ?? {}) as Angle;
  return part(angle) && part(elevation);
};

/** How near counts as standing there. The motor turns in steps, and one step up or down is the larger one. */
export const near = (a: Angle, b: Angle) =>
  Math.abs(a.angle - b.angle) <= 3 && Math.abs(a.elevation - b.elevation) <= 7;
