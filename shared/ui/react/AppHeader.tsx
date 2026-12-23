import type { ReactNode } from 'react';
import './app-header.css';

export function AppHeader({
  title,
  home,
  theme,
  toggleTheme,
  children,
  actions,
  subtitle,
}: {
  title: string;
  home: string;
  theme: string;
  toggleTheme: () => void;
  children?: ReactNode;
  actions?: ReactNode;
  subtitle?: ReactNode;
}) {
  const light = theme === 'light';
  const themeLabel = light ? 'מצב כהה' : 'מצב בהיר';
  return (
    <header className="app-header">
      <div className="app-header-inner">
        <div className="app-header-brand">
          <a className="app-header-home home-link" href={home} aria-label="דף הבית" title="דף הבית">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z" />
              <path d="M9 21v-8h6v8" />
            </svg>
          </a>
          <div className="app-header-title">
            <h1 dir="auto" data-page-entry>
              {title}
            </h1>
            {subtitle}
          </div>
        </div>
        {children && <div className="app-header-center">{children}</div>}
        <div className="app-header-actions">
          {actions}
          <button
            className="app-header-theme"
            type="button"
            onClick={toggleTheme}
            aria-label={themeLabel}
            title={themeLabel}
          >
            {light ? (
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M20.9 13.35A9 9 0 0 1 10.65 3.1 9 9 0 1 0 20.9 13.35Z" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="12" cy="12" r="4" />
                <path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42m0-14.14-1.42 1.42m-11.3 11.3-1.42 1.42" />
              </svg>
            )}
          </button>
        </div>
      </div>
    </header>
  );
}
