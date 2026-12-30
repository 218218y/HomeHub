import type { Language } from '../../../../packages/i18n';

const locale = (lang: Language) => (lang === 'he' ? 'he-IL' : 'en-GB');
const timeZone = 'Asia/Jerusalem';

export const dateTimeFormat = (lang: Language, seconds = false) =>
  new Intl.DateTimeFormat(locale(lang), { dateStyle: 'medium', timeStyle: seconds ? 'medium' : 'short', timeZone });

export const timeFormat = (lang: Language, seconds = false) =>
  new Intl.DateTimeFormat(locale(lang), {
    hour: '2-digit',
    minute: '2-digit',
    ...(seconds ? { second: '2-digit' } : {}),
    hourCycle: 'h23',
    timeZone,
  });
