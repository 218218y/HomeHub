// Quantities as they are said in the house. No browser globals.
const watts = new Intl.NumberFormat('en-US');
export const wattsText = (value: number) => watts.format(value) + ' W';

/** A length of time as it is said: 45 minutes, an hour, an hour and a half, 2 hours and 15 minutes. */
export function lengthText(minutes: number) {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return rest + ' דק׳';
  const whole = hours === 1 ? 'שעה' : hours === 2 ? 'שעתיים' : hours + ' שעות';
  return whole + (rest === 30 ? ' וחצי' : rest ? ` ו־${rest} דק׳` : '');
}

/** What is left of a timer that the device reports as hours, minutes and seconds, or nothing. */
export function remainingText(clock: string | null) {
  const [hours = 0, minutes = 0, seconds = 0] = (clock ?? '').split(':').map(Number);
  const left = Math.ceil(hours * 60 + minutes + seconds / 60);
  return left > 0 ? lengthText(left) : undefined;
}
