// @ts-check
// The cloud page and LAN gateway must be different HTTPS sibling origins.
// This is an explicit trust relationship, not a CORS allowlist.
const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** @param {unknown} value */
export function httpsOrigin(value) {
  if (typeof value !== 'string' || value.length > 270) throw new Error('Invalid HTTPS origin');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.origin !== value || !dnsName.test(url.hostname) || url.hostname.length > 253) {
    throw new Error('Use a canonical HTTPS DNS origin without a path or credentials');
  }
  return url;
}
/**
 * @param {unknown} cloud
 * @param {unknown} gateway
 */
export function cloudOrigins(cloud, gateway) {
  const site = httpsOrigin(cloud);
  const local = httpsOrigin(gateway);
  const parent = (/** @type {string} */ host) => host.split('.').slice(1).join('.');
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
 * @param {string} policy
 * @param {string | null | undefined} cloudOrigin
 */
export function cloudFramePolicy(policy, cloudOrigin, sameOriginFrame = false) {
  if (!cloudOrigin && !sameOriginFrame) return policy;
  // The gateway is authoritative for embedding; retain every other upstream CSP directive.
  const directives = policy
    .split(';')
    .map(value => value.trim())
    .filter(value => value && !/^frame-ancestors(?:\s|$)/i.test(value));
  return [...directives, "frame-ancestors 'self'" + (cloudOrigin ? ' ' + cloudOrigin : '')].join('; ');
}
