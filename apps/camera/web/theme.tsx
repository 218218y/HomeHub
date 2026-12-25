import { useContext } from 'react';
import { useTheme } from '../../../shared/ui/react/device-ui.tsx';
import { IconAsset } from '../../../shared/ui/react/Icon.tsx';

/** The theme button. Before its page runs, it only holds the place. */
export function ThemeToggle({ light, toggle }: { light?: boolean; toggle?: () => void }) {
  const icons = useContext(IconAsset);
  const label = light === undefined ? 'החלפת ערכת נושא' : light ? 'מעבר למצב כהה' : 'מעבר למצב בהיר';
  return (
    <button
      type="button"
      className="icon-button toolbar-icon theme-toggle"
      aria-label={label}
      title={label}
      onClick={toggle}
    >
      <svg aria-hidden="true">
        <use data-next-theme="light" href={icons + '#sun'} />
        <use data-next-theme="dark" href={icons + '#moon'} />
      </svg>
    </button>
  );
}

export function CameraTheme() {
  const { theme, setTheme } = useTheme();
  const light = theme === 'light';
  return <ThemeToggle light={light} toggle={() => setTheme(light ? 'dark' : 'light')} />;
}
