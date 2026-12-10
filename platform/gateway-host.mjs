import { gatewayTrustBoundary } from './gateway-network.mts';

export function gatewayHost(loadSettings, loadTls, listen, revoke, report) {
  let settings;
  let requested = false;
  let server;
  let error = null;
  let expires = null;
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
        const tls = await loadTls(settings);
        if (stopped) return;
        if (server?.listening) server.setSecureContext(tls.options);
        else {
          const opened = await listen(settings, tls.options);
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
        certificateSource = settings.tlsSource ?? 'local';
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
