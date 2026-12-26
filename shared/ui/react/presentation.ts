export type ThemePreference = 'dark' | 'light' | 'system';
export type ResolvedTheme = Exclude<ThemePreference, 'system'>;

declare global {
  interface Window {
    homeHubPresentation?: {
      readonly preference: ThemePreference;
      readonly resolvedTheme: ResolvedTheme;
      readonly explicitChoice: boolean;
      subscribe(listener: () => void): () => void;
      set(value: ThemePreference | 'en' | 'he'): void;
      cache(value: ThemePreference): void;
      restore(): void;
    };
  }
}

export function subscribePresentation(listener: () => void) {
  return window.homeHubPresentation?.subscribe(listener) ?? (() => {});
}

export function resolvedTheme(): ResolvedTheme {
  return window.homeHubPresentation?.resolvedTheme ?? 'light';
}

export function themePreference(): ThemePreference {
  return window.homeHubPresentation?.preference ?? 'light';
}
