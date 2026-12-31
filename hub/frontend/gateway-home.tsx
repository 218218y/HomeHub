import { createRoot } from 'react-dom/client';
import { HomeCardGrid } from './home-grid.tsx';
import { gatewayShortcutPorts, sameShortcutPorts, type ShortcutPorts } from './home-shortcut-source.mts';
import { HomeDevices } from './home-devices.tsx';
import { ScheduleCenter } from './schedule-center.tsx';
import { IconAsset } from '../../shared/ui/react/Icon.tsx';

type GatewayApp = { id: string; status: string; available: boolean; url: string };
const apps = createRoot(document.getElementById('apps')!);
const shortcuts = createRoot(document.getElementById('home-shortcuts')!);
let ports: ShortcutPorts = {};
export function renderDashboard(
  rows: GatewayApp[] | null,
  role: 'view' | 'control' = 'view',
  iconAsset = '/assets/icons.svg',
) {
  const port = Number(location.port);
  if (!rows) {
    ports = {};
    apps.render(null);
    shortcuts.render(null);
    return;
  }
  const nextPorts = gatewayShortcutPorts(rows, port);
  if (!sameShortcutPorts(ports, nextPorts)) ports = nextPorts;
  const targets = new Map(rows.map(app => [app.id, { url: app.url, available: app.available }]));
  apps.render(
    <IconAsset.Provider value={iconAsset}>
      <HomeCardGrid gateway={targets} status={new Map(rows.map(app => [app.id, app.status]))} />
    </IconAsset.Provider>,
  );
  shortcuts.render(
    <IconAsset.Provider value={iconAsset}>
      <HomeDevices control={role === 'control'} ports={ports} statuses={rows.map(app => ({ ...app, port }))} />
      <ScheduleCenter targets={targets} control={role === 'control'} />
    </IconAsset.Provider>,
  );
}
