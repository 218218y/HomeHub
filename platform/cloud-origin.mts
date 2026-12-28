// The cloud page and LAN gateway must be different HTTPS sibling origins.
// This is an explicit trust relationship, not a CORS allowlist.
const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export function httpsOrigin(value: unknown) {
  if (typeof value !== 'string' || value.length > 270) throw new Error('Invalid HTTPS origin');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.origin !== value || !dnsName.test(url.hostname) || url.hostname.length > 253) {
    throw new Error('Use a canonical HTTPS DNS origin without a path or credentials');
  }
  return url;
}
export function cloudOrigins(cloud: unknown, gateway: unknown) {
  const site = httpsOrigin(cloud);
  const local = httpsOrigin(gateway);
  const parent = (host: string) => host.split('.').slice(1).join('.');
  if (
    site.port ||
    Number(local.port) < 1024 ||
    Number(local.port) > 65535 ||
    site.hostname === local.hostname ||
    parent(site.hostname) !== parent(local.hostname) ||
    !parent(site.hostname).includes('.')
  )
    throw new Error('Use distinct HTTPS sibling hostnames under your own domain');
  return { cloudOrigin: site.origin, gatewayOrigin: local.origin };
}
/**
 * Whether the home page asks for the camera page inside one of its cards, as it does in a browser
 * without MediaSource. No other application opens inside a page of this origin.
 */
export function isCameraCard(
  target: { id: string; search: string },
  headers: Record<string, string | string[] | undefined>,
  origin: string,
) {
  const query = new URLSearchParams(target.search);
  const [shortcut = '', ...others] = query.getAll('homeShortcut');
  const parents = query.getAll('shortcutParent');
  return (
    target.id === 'camera' &&
    headers['sec-fetch-dest'] === 'iframe' &&
    headers['sec-fetch-site'] === 'same-origin' &&
    !others.length &&
    /^[A-Za-z0-9_:-]{1,96}$/.test(shortcut) &&
    parents.length === 1 &&
    parents[0] === origin
  );
}
export function cloudFramePolicy(policy: string, cloudOrigin: string | null | undefined, sameOriginFrame = false) {
  if (!cloudOrigin && !sameOriginFrame) return policy;
  // The gateway is authoritative for embedding; retain every other upstream CSP directive.
  const directives = policy
    .split(';')
    .map(value => value.trim())
    .filter(value => value && !/^frame-ancestors(?:\s|$)/i.test(value));
  return [...directives, "frame-ancestors 'self'" + (cloudOrigin ? ' ' + cloudOrigin : '')].join('; ');
}
