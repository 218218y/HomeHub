import { list, record } from './schedule-catalog.mts';
// Replay only. A gap breaks continuity. After a crossing we require a reading
// below the reset threshold before counting another event.
export function crossings(data: unknown, high: number, reset: number, duration: number, now: number) {
  if (
    ![high, reset, duration].every(Number.isInteger) ||
    high > 1000 ||
    reset < 0 ||
    high <= reset ||
    duration < 1 ||
    duration > 60
  )
    throw Error('Invalid condition');
  const samples = list(record(data).samples);
  const events: number[] = [];
  let last = -Infinity,
    armed = false,
    since: number | undefined;
  for (const { time, pm25 } of samples) {
    if (
      typeof time !== 'number' ||
      !Number.isSafeInteger(time) ||
      time <= last ||
      time > now ||
      typeof pm25 !== 'number' ||
      !Number.isFinite(pm25) ||
      pm25 < 0 ||
      pm25 > 1000
    )
      throw Error('Invalid reading');
    if (time - last > 90) {
      armed = false;
      since = undefined;
    }
    last = time;
    if (pm25 <= reset) armed = true;
    if (!armed || pm25 < high) {
      since = undefined;
      continue;
    }
    since ??= time;
    if (time - since >= duration * 60) {
      events.push(time);
      armed = false;
      since = undefined;
    }
  }
  return { events, stale: now - last > 120, count: samples.length };
}
