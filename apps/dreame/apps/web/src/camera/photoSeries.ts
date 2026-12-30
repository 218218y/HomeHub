import type { CameraPhoto } from '../../../../packages/api-contracts/index.ts';

// While the camera is watched, a photo is taken every few seconds.
const sameSeriesMs = 60_000;

/** Groups photos that were taken one after another. The photos and the groups begin with the newest. */
export function photoSeries(photos: readonly CameraPhoto[]): CameraPhoto[][] {
  const series: CameraPhoto[][] = [];
  for (const photo of photos) {
    const current = series.at(-1);
    const next = current?.at(-1);
    // Zero: the time is not known, so nothing tells what it belongs to.
    if (current && next && photo.takenAt > 0 && next.takenAt - photo.takenAt <= sameSeriesMs) current.push(photo);
    else series.push([photo]);
  }
  return series;
}
