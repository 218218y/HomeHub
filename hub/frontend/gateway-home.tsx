import { createRoot } from 'react-dom/client';
import { HomeCardGrid } from './home-grid.tsx';
import { HomeDevices } from './home-devices.tsx';

type GatewayApp = { id: string; status: string; available: boolean; url: string };
const apps = createRoot(document.getElementById('apps')!);
const shortcuts = createRoot(document.getElementById('home-shortcuts')!);
export function renderDashboard(rows: GatewayApp[] | null) {
  const port = Number(location.port);
  document.documentElement.dataset.shortcutPorts = (rows ?? []).map(app => `${app.id}:${port}`).join(',');
  if (!rows) { apps.render(null); shortcuts.render(null); return; }
  const targets = new Map(rows.map(app => [app.id, {url: app.url, available: app.available}]));
  apps.render(<HomeCardGrid gateway={targets} status={new Map(rows.map(app => [app.id, app.status]))} />);
  shortcuts.render(<HomeDevices key={rows.map(app => app.id).sort().join(',')} statuses={rows.map(app => ({...app, port}))} />);
}
