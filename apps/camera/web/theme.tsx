import { useEffect } from 'react';
import { useTheme } from '../../../shared/ui/react/device-ui.tsx';

const icon = '/assets/icons.svg';

function Toggle({ light, icons = icon, toggle }: { light: boolean; icons?: string; toggle?: () => void }) {
  const label = light ? 'מעבר למצב כהה' : 'מעבר למצב בהיר';
  return <button type="button" className="icon-button toolbar-icon theme-toggle"
    aria-label={label} title={label} onClick={toggle}>
    <svg aria-hidden="true"><use href={icons + '#' + (light ? 'moon' : 'sun')} /></svg>
  </button>;
}

export function ThemeSlot() {
  return <span id="camera-theme" className="camera-theme-slot"><Toggle light={false} /></span>;
}

export function CameraTheme({ icons }: { icons: string }) {
  const { theme, setTheme } = useTheme('camera-hub.theme');
  const light = theme === 'light';
  useEffect(() => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) meta.content = light ? '#f5f3ee' : '#111417';
  }, [light]);
  return <Toggle light={light} icons={icons} toggle={() => setTheme(light ? 'dark' : 'light')} />;
}
