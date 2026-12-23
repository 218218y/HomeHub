// @ts-check
import { gatewayPeers, gatewayTrustBoundary } from './gateway-network.mts';

/**
 * @typedef {NonNullable<Parameters<typeof gatewayTrustBoundary>[0]> & { tlsSource?: string | undefined, cloudOrigin?: string | null | undefined,
 *   port?: number, accepts?: (peer: string | undefined) => boolean }} HostSettings
 * @typedef {{ options: import('node:tls').SecureContextOptions, expiresAt: string }} HostTls
 * @typedef {'configInvalid' | 'conflict' | 'interfaceUnavailable' | 'accountsUnavailable' | 'certificateUnavailable' | 'listenFailed'} FailureReason
 */

/** @type {readonly string[]} */
const reportedReasons = ['configInvalid', 'conflict', 'interfaceUnavailable', 'accountsUnavailable'];
/**
 * A loader may name why it refused; anything else is an invalid configuration.
 * @param {unknown} error
 * @returns {FailureReason}
 */
export function loadFailureReason(error) {
  const reason = error instanceof Error && 'reason' in error ? error.reason : undefined;
  return typeof reason === 'string' && reportedReasons.includes(reason)
    ? /** @type {FailureReason} */ (reason)
    : 'configInvalid';
}

/**
 * One HTTPS listener: its settings, certificate, retry schedule and status.
 * @template {HostSettings} Settings
 * @param {(requested: (enabled: boolean) => void) => Promise<Settings | null>} loadSettings
 * @param {(settings: Settings) => Promise<HostTls>} loadTls
 * @param {(settings: Settings, options: HostTls['options']) => Promise<import('node:https').Server>} listen
 * @param {(settings: Settings) => void} revoke closes the authorization handles of the listener opened with these settings
 * @param {(event: string) => void} report
 * @param {(settings: Settings) => unknown} [restrict] the peer list of an open listener changed within its trust boundary
 */
export function gatewayHost(loadSettings, loadTls, listen, revoke, report, restrict = () => {}) {
  /** @type {Settings | null | undefined} */
  let settings;
  /** @type {Settings | undefined} the settings the open server's sessions are bound to */
  let bound;
  let requested = false;
  /** @type {import('node:https').Server | null | undefined} */
  let server;
  /** @type {string | null} */
  let error = null;
  /** @type {FailureReason | null} */
  let reason = null;
  /** @type {string | null} */
  let expires = null;
  /** @type {string | null} */
  let certificateSource = null;
  let checking = false;
  let stopped = false;
  let next = 0;
  let failures = 0;

  function close() {
    const owner = bound;
    bound = undefined;
    if (owner) revoke(owner);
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
    if (server && expires && Date.parse(expires) <= now) {
      close();
      next = 0;
    }
    if (checking || now < next) return;
    checking = true;
    /** @type {FailureReason} */
    let stage = 'configInvalid';
    try {
      let config;
      try {
        config = await loadSettings(enabled => {
          requested = enabled;
        });
      } catch (failure) {
        stage = loadFailureReason(failure);
        close();
        settings = undefined;
        throw failure;
      }
      if (stopped) return;
      if (gatewayTrustBoundary(settings) !== gatewayTrustBoundary(config)) close();
      const previous = settings;
      settings = config;
      if (!config) {
        expires = null;
        certificateSource = null;
      } else {
        // Within one trust boundary only the peers may change. The open listener reads them
        // from `settings` on every request; sessions of a peer that was removed end now.
        if (server && gatewayPeers(previous) !== gatewayPeers(config))
          await Promise.resolve(restrict(config)).catch(() => {});
        stage = 'certificateUnavailable';
        const tls = await loadTls(config);
        if (stopped) return;
        if (server?.listening) server.setSecureContext(tls.options);
        else {
          stage = 'listenFailed';
          const opened = await listen(
            /** @type {Settings} */ ({ ...config, accepts: peer => Boolean(settings?.accepts?.(peer)) }),
            tls.options,
          );
          server = opened;
          bound = config;
          if (stopped) {
            close();
            return;
          }
          opened.on('error', () => {
            if (server !== opened) return;
            close();
            error = 'lanListenerFailed';
            reason = 'listenFailed';
            next = 0;
            report(error);
          });
          report('ready');
        }
        expires = tls.expiresAt;
        certificateSource = config.tlsSource ?? 'local';
      }
      error = null;
      reason = null;
      failures = 0;
      next = now + 30000;
    } catch {
      if (expires && Date.parse(expires) <= now) close();
      const issue = server?.listening ? 'lanCertificateReloadFailed' : 'lanStartupFailed';
      if (error !== issue) report(issue);
      error = issue;
      reason = stage;
      next = now + Math.min(60000, 2500 * 2 ** Math.min(++failures - 1, 5));
    } finally {
      checking = false;
    }
  }

  function status() {
    return {
      enabled: requested,
      listening: Boolean(server?.listening),
      error,
      reason,
      nextAttemptAt: failures ? new Date(next).toISOString() : null,
      certificateSource,
      certificateExpiresAt: expires,
      certificateExpiresSoon: expires !== null && Date.parse(expires) - Date.now() < 14 * 86400000,
      ...(settings && {
        origin: settings.origin,
        address: settings.address,
        port: settings.port,
        subnets: settings.subnets,
        cloudOrigin: settings.cloudOrigin,
        scope: settings.scope ?? 'lan',
        interfaceName: settings.interfaceName,
      }),
    };
  }
  return {
    tick,
    status,
    shutdown: () => {
      stopped = true;
      close();
    },
  };
}
