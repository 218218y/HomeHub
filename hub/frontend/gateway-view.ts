import registry from '../../config/apps.json';
import type { AppStatus } from './system-client.ts';

// The gateway marks each page that it passes on; a page that the Hub serves by itself has no mark.
const hint = (name: 'role' | 'device') =>
  document.querySelector(`meta[name="homehub-gateway-${name}"]`)?.getAttribute('content') ?? null;

/** The name of this browser in the list of signed-in devices, or null on the home computer's own page. */
export const gatewayDevice = () => hint('device');

const pages: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(registry.apps).map(([id, app]) => [id, app.page]),
);
/** An application's own address answers only on the home computer; elsewhere it is reached through the gateway. */
export function appLink({ id, url }: Pick<AppStatus, 'id' | 'url'>) {
  if (hint('role') === null) return url;
  return id === 'hub' ? '/' : '/apps/' + id + (pages[id] ?? '/');
}
