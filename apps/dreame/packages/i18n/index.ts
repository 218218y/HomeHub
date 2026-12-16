import { he } from './he.ts';

export { he };
export type Language = 'he' | 'en';
export type TextKey = keyof typeof he;
export type Translations = Record<TextKey, string>;

// Hebrew is the default and fallback table. Other languages are separate chunks,
// so the first screen does not download and parse text that is not displayed.
export const loadTranslations = (language: Language): Promise<Translations> =>
  language === 'en' ? import('./en.ts').then(table => table.en) : Promise.resolve(he);
