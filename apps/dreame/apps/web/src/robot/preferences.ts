export function readPreference(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return undefined;
  }
}

export function savePreference(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function')
      window.dispatchEvent(new Event('homehub:preferences-changed'));
  } catch {
    /* Keep the current choice for this page. */
  }
}
