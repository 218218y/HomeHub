import { useEffect, useState } from 'react';
import { he, loadTranslations, type Language, type Translations } from '../../../packages/i18n';

const loaded = new Map<Language, Translations>([['he', he]]);

export const documentLanguage = (): Language => (document.documentElement.lang === 'en' ? 'en' : 'he');

export async function preloadTranslations(language: Language) {
  if (!loaded.has(language)) loaded.set(language, await loadTranslations(language));
}

// Hebrew stays on screen while another table arrives, or if it cannot be
// fetched (for example after an update replaced the files of an open page).
export function useTranslations(language: Language): Translations {
  const [, setReady] = useState(() => (loaded.has(language) ? language : undefined));
  useEffect(() => {
    let active = true;
    preloadTranslations(language).then(
      () => {
        if (active) setReady(language);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [language]);
  return loaded.get(language) ?? he;
}
