// The time of a schedule as it is said, on the clock of the house. No browser globals.
const dayOf = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jerusalem', dateStyle: 'short' });
const hourOf = new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit' });
const dateOf = new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', day: 'numeric', month: 'numeric' });
const weekdayOf = new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', weekday: 'long' });

export const clockTime = (time: number) => hourOf.format(time);

/** Yesterday, today, tomorrow, a day of the coming week or a date. */
export function nearDay(time: number, now = Date.now()): string {
  const days = Math.round((Date.parse(dayOf.format(time)) - Date.parse(dayOf.format(now))) / 86_400_000);
  const near = { '-1': 'אתמול', 0: 'היום', 1: 'מחר' }[days];
  return near ?? (days > 1 && days < 7 ? weekdayOf.format(time) : dateOf.format(time));
}

export const nearTime = (time: number, now = Date.now()) => nearDay(time, now) + ' ב־' + clockTime(time);
