// @ts-check
import { gatewayTrustBoundary } from './gateway-network.mts';

/**
 * @typedef {NonNullable<Parameters<typeof gatewayTrustBoundary>[0]> & { tlsSource?: string | undefined, cloudOrigin?: string | null | undefined, port?: number }} HostSettings
 * @typedef {{ options: import('node:tls').SecureContextOptions, expiresAt: string }} HostTls
 */

/**
 * @template {HostSettings} Settings
 * @param {(requested: (enabled: boolean) => void) => Promise<Settings | null>} loadSettings
 * @param {(settings: Settings) => Promise<HostTls>} loadTls
 * @param {(settings: Settings, options: HostTls['options']) => Promise<import('node:https').Server>} listen
 * @param {() => void} revoke
 * @param {(event: string) => void} report
 */
export function gatewayHost(loadSettings, loadTls, listen, revoke, report) {
  /** @type {Settings | null | undefined} */
  let settings;
  let requested = false;
  /** @type {import('node:https').Server | null | undefined} */
  let server;
  /** @type {string | null} */
  let error = null;
  /** @type {string | null} */
  let expires = null;
  /** @type {string | null} */
  let certificateSource = null;
  let checking = false;
  let stopped = false;
  let next = 0;
  let failures = 0;

  function close() {
    revoke();
    const current = server;
    server = null;
    expires = null;
    certificateSource = null;
    current?.close();
    current?.closeAllConnections();
  }

  async function tick(now = Date.now()) {
    if (stopped) return;
    // An expired active context must not survive a renewal backoff.
    if (server && expires && Date.parse(expires) <= now) { close(); next = 0; }
    if (checking || now < next) return;
    checking = true;
    try {
      let config;
      try { config = await loadSettings(enabled => { requested = enabled; }); }
      catch (error) { settings = undefined; close(); throw error; }
      if (stopped) return;
      if (gatewayTrustBoundary(settings) !== gatewayTrustBoundary(config)) close();
      settings = config;
      if (!config) { expires = null; certificateSource = null; }
      else {
        const tls = await loadTls(config);
        if (stopped) return;
        if (server?.listening) server.setSecureContext(tls.options);
        else {
          const opened = await listen(config, tls.options);
          server = opened;
          if (stopped) { close(); return; }
          opened.on('error', () => {
            if (server !== opened) return;
            close();
            error = 'lanListenerFailed';
            next = 0;
            report(error);
          });
          report('ready');
        }
        expires = tls.expiresAt;
        certificateSource = config.tlsSource ?? 'local';
      }
      error = null;
      failures = 0;
      next = now + 30000;
    } catch {
      if (expires && Date.parse(expires) <= now) close();
      const issue = server?.listening ? 'lanCertificateReloadFailed' : 'lanStartupFailed';
      if (error !== issue) report(issue);
      error = issue;
      next = now + Math.min(60000, 2500 * 2 ** Math.min(++failures - 1, 5));
    } finally { checking = false; }
  }

  function status() {
    return { enabled: requested, listening: Boolean(server?.listening), error,
      nextAttemptAt: failures ? new Date(next).toISOString() : null,
      certificateSource, certificateExpiresAt: expires, certificateExpiresSoon: expires !== null && Date.parse(expires) - Date.now() < 14 * 86400000,
      ...(settings && { origin: settings.origin, address: settings.address, port: settings.port, subnets: settings.subnets, cloudOrigin: settings.cloudOrigin, scope: settings.scope ?? 'lan', interfaceName: settings.interfaceName }) };
  }
  return { tick, status, shutdown: () => { stopped = true; close(); } };
}
