import { createRoot } from 'react-dom/client';
import { HomeCardGrid } from './home-grid.tsx';
import { gatewayShortcutPorts, sameShortcutPorts, type ShortcutPorts } from './home-shortcut-source.mts';
import { HomeDevices } from './home-devices.tsx';
import { HomeProblems } from './home-problems.tsx';
import { ruleApps } from '../../shared/contracts/home-rules.mts';
import { Schedules } from './schedules.tsx';
import { IconAsset } from '../../shared/ui/react/Icon.tsx';

type GatewayApp = { id: string; status: string; available: boolean; url: string };
const apps = createRoot(document.getElementById('apps')!);
const shortcuts = createRoot(document.getElementById('home-shortcuts')!);
// The page may come from a computer that was not updated yet.
const problemsMount = document.getElementById('home-problems');
const problems = problemsMount && createRoot(problemsMount);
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
    problems?.render(null);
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
  // What is wrong in the home is told to an account that controls all of it.
  const everything = role === 'control' && ruleApps.every(app => targets.has(app));
  problems?.render(everything && <HomeProblems iconAsset={iconAsset} />);
  shortcuts.render(
    <IconAsset.Provider value={iconAsset}>
      <HomeDevices control={role === 'control'} ports={ports} statuses={rows.map(app => ({ ...app, port }))} />
      <Schedules targets={targets} control={role === 'control'} />
    </IconAsset.Provider>,
  );
}
