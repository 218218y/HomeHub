import { useContext } from 'react';
import { useTheme } from '../../../shared/ui/react/device-ui.tsx';
import { CameraAssetPrefix } from './page-assets.tsx';

function Toggle({ light, icons, toggle }: { light?: boolean; icons: string; toggle?: () => void }) {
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

export function ThemeSlot() {
  const prefix = useContext(CameraAssetPrefix);
  return (
    <span id="camera-theme" className="camera-theme-slot">
      <Toggle icons={prefix + 'assets/icons.svg'} />
    </span>
  );
}

export function CameraTheme({ icons }: { icons: string }) {
  const { theme, setTheme } = useTheme();
  const light = theme === 'light';
  return <Toggle light={light} icons={icons} toggle={() => setTheme(light ? 'dark' : 'light')} />;
}
