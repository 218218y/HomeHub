/** A length of time as it is said: 45 minutes, an hour, an hour and a half, 2 hours and 15 minutes. */
export function lengthText(minutes: number) {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return rest + ' דק׳';
  const whole = hours === 1 ? 'שעה' : hours === 2 ? 'שעתיים' : hours + ' שעות';
  return whole + (rest === 30 ? ' וחצי' : rest ? ` ו־${rest} דק׳` : '');
}
