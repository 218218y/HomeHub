import {
  CalendarClock,
  CalendarDays,
  Camera,
  Globe2,
  LayoutGrid,
  Moon,
  Plug,
  Settings2,
  Sun,
  type LucideIcon,
} from 'lucide-react';
import { useSyncExternalStore } from 'react';
import { resolvedTheme, subscribePresentation } from '../../../../../../shared/ui/react/presentation';
import type { Language, TextKey } from '../../../../packages/i18n';
import { mount } from '../api';
import type { Dashboard } from '../robot/useDashboard';
import { RobotMark } from './RobotMark';

export type Page = 'control' | 'station' | 'history' | 'schedules' | 'photos' | 'settings';

const pages: readonly (readonly [Page, LucideIcon])[] = [
  ['control', LayoutGrid],
  ['station', Plug],
  ['history', CalendarDays],
  ['schedules', CalendarClock],
  ['photos', Camera],
  ['settings', Settings2],
];

export const setLanguage = (value: Language) => window.homeHubPresentation?.set(value);

function ThemeButton({ lang }: { lang: Language }) {
  const theme = useSyncExternalStore(subscribePresentation, resolvedTheme);
  const label =
    lang === 'he'
      ? theme === 'dark'
        ? 'מעבר למצב בהיר'
        : 'מעבר למצב כהה'
      : theme === 'dark'
        ? 'Switch to light mode'
        : 'Switch to dark mode';
  return (
    <button
      type="button"
      className="icon-button dreame-theme-toggle"
      aria-label={label}
      title={label}
      onClick={() => {
        const presentation = window.homeHubPresentation;
        if (presentation) presentation.set(presentation.resolvedTheme === 'dark' ? 'light' : 'dark');
      }}
    >
      {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
    </button>
  );
}

function Brand({ t, open }: { t: (key: TextKey) => string; open: (page: Page) => void }) {
  return (
    <>
      <a className="home-link" href={mount ? '/' : '/home'} aria-label={t('home')} title={t('home')}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z" />
          <path d="M9 21v-8h6v8" />
        </svg>
      </a>
      <a
        className="brand"
        href="#"
        onClick={event => {
          event.preventDefault();
          open('control');
        }}
      >
        <strong dir="ltr">
          Dreame<span> Control</span>
        </strong>
      </a>
    </>
  );
}

type Props = { dashboard: Dashboard; page: Page; open: (page: Page) => void };

export function MobileHeader({ dashboard, open }: Omit<Props, 'page'>) {
  return (
    <header className="mobile-brand">
      <Brand t={dashboard.t} open={open} />
      <ThemeButton lang={dashboard.lang} />
    </header>
  );
}

export function Sidebar({ dashboard, page, open }: Props) {
  const { t, lang } = dashboard;
  return (
    <aside className="sidebar">
      <header className="sidebar-brand">
        <Brand t={t} open={open} />
      </header>
      <div className="sidebar-content">
        <div className="nav-label">{t('sectionMain')}</div>
        <nav aria-label={t('workspace')}>
          {pages.map(([key, Icon]) => (
            <button
              key={key}
              className={page === key ? 'nav-active' : ''}
              aria-current={page === key ? 'page' : undefined}
              aria-label={t(key)}
              onClick={() => open(key)}
            >
              <Icon size={19} />
              <span>{t(key)}</span>
            </button>
          ))}
        </nav>
      </div>
      <div className="sidebar-bottom">
        <button className="device-shortcut" onClick={() => open('settings')}>
          <RobotMark />
          <span>
            <strong dir="auto">{robotName(dashboard)}</strong>
            <small>
              <i />
              {t(dashboard.connection)}
            </small>
          </span>
        </button>
        <div className="sidebar-preferences">
          <button className="side-language" onClick={() => setLanguage(lang === 'he' ? 'en' : 'he')}>
            <Globe2 size={16} />
            {lang === 'he' ? t('english') : t('hebrew')}
          </button>
          <ThemeButton lang={lang} />
        </div>
      </div>
    </aside>
  );
}

export const robotName = ({ snapshot }: Pick<Dashboard, 'snapshot'>) => snapshot.device?.name || 'Dreame L20 Ultra';
