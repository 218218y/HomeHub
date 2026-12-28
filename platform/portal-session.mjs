// @ts-check
// Browser-side session lifecycle. Authorization itself remains on the Gateway.
/** @typedef {{id:string, label:string, status:string, available:boolean, url:string}} PortalApp */
/** @typedef {{apiVersion:1, role:'view'|'control', manage:boolean, remoteDesktop:boolean, remoteUser?:string, apps:PortalApp[]}} PortalStatus */
/** @typedef {{kind:'loading'|'guest'|'unavailable'|'mutating'|'logoutFailed'|'suspended', message:string, operation?:'login'|'logout', canLogout?:boolean, refused?:boolean} | {kind:'authenticated', status:PortalStatus}} PortalView */
/** @param {unknown} value @returns {value is Record<string, unknown>} */
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/** @param {unknown} value @returns {PortalStatus} */
export function decodePortalStatus(value) {
  if (
    !object(value) ||
    value.apiVersion !== 1 ||
    (value.role !== 'view' && value.role !== 'control') ||
    !Array.isArray(value.apps) ||
    value.apps.length > 64
  )
    throw new Error('Invalid portal status');
  /** @type {PortalApp[]} */
  const apps = [];
  const seen = new Set();
  const statuses = new Set([
    'maintenance',
    'invalid',
    'conflict',
    'stopped',
    'ready',
    'degraded',
    'retrying',
    'starting',
    'missing',
  ]);
  for (const row of value.apps) {
    if (
      !object(row) ||
      typeof row.id !== 'string' ||
      !/^[a-z][a-z0-9-]{0,31}$/.test(row.id) ||
      seen.has(row.id) ||
      typeof row.label !== 'string' ||
      typeof row.status !== 'string' ||
      !statuses.has(row.status) ||
      typeof row.available !== 'boolean' ||
      row.url !== '/apps/' + row.id + (row.id === 'camera' ? '/cameras/' : '/')
    )
      throw new Error('Invalid portal application');
    seen.add(row.id);
    apps.push({ id: row.id, label: row.label, status: row.status, available: row.available, url: row.url });
  }
  return {
    apiVersion: 1,
    role: value.role,
    manage: value.manage === true,
    remoteDesktop: value.remoteDesktop === true,
    ...(typeof value.remoteUser === 'string' && { remoteUser: value.remoteUser }),
    apps,
  };
}

/**
 * A module import cannot be cancelled by fetch's signal. Stop waiting at the
 * deadline without dropping a possible late rejection from the underlying task.
 * @template T @param {Promise<T>} task @param {AbortSignal} signal @returns {Promise<T>}
 */
export function waitForPortalTask(task, signal) {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', stop);
    const stop = () => {
      cleanup();
      reject(signal.reason);
    };
    signal.addEventListener('abort', stop, { once: true });
    task.then(
      value => {
        cleanup();
        resolve(value);
      },
      error => {
        cleanup();
        reject(error);
      },
    );
    if (signal.aborted) stop();
  });
}

/**
 * Reads are replaceable and cancellable; authentication mutations are serialized
 * and never automatically retried. A stale read cannot publish after a mutation
 * or page suspension, even when the underlying transport ignores cancellation.
 * @param {{read:(signal:AbortSignal)=>Promise<PortalStatus|null>, mutate:(operation:'login'|'logout', body:unknown)=>Promise<number>, render:(view:PortalView)=>void}} io
 */
export function createPortalSession(io) {
  /** @type {PortalView} */
  let view = { kind: 'loading', message: 'בודק את החיבור…' };
  let suspended = false;
  let busy = false;
  let mayBeAuthenticated = false;
  /** A reading failed while the page was signed in, and the page still shows what it had. */
  let missed = false;
  /** @type {AbortController|undefined} */
  let reading;
  /** @param {PortalView} next */
  function publish(next) {
    view = next;
    if (!suspended) io.render(next);
  }
  function invalidateRead() {
    const previous = reading;
    reading = undefined;
    previous?.abort();
  }
  async function refresh() {
    if (suspended || busy || reading || view.kind === 'logoutFailed') return;
    const owner = new AbortController();
    reading = owner;
    try {
      const status = await io.read(owner.signal);
      if (reading !== owner) return;
      missed = false;
      mayBeAuthenticated = status !== null;
      publish(status ? { kind: 'authenticated', status } : { kind: 'guest', message: '' });
    } catch {
      if (reading !== owner) return;
      // A network that wakes up with the page loses one reading. The gateway still judges every request of
      // the page, so what it shows stays until a second reading fails too.
      if (view.kind === 'authenticated' && !missed) missed = true;
      else
        publish({
          kind: 'unavailable',
          canLogout: mayBeAuthenticated,
          message: 'לא ניתן לאמת את מצב החיבור. מנסה שוב…',
        });
    } finally {
      if (reading === owner) reading = undefined;
    }
  }
  /** @param {'login'|'logout'} operation @param {unknown} body */
  async function action(operation, body) {
    if (
      suspended ||
      busy ||
      (operation === 'login'
        ? !['guest', 'unavailable'].includes(view.kind) || mayBeAuthenticated
        : !['authenticated', 'logoutFailed'].includes(view.kind) &&
          !(view.kind === 'unavailable' && mayBeAuthenticated))
    )
      return false;
    busy = true;
    invalidateRead();
    publish({ kind: 'mutating', operation, message: operation === 'login' ? 'מתחבר…' : 'יוצא מהחשבון…' });
    try {
      const code = await io.mutate(operation, body);
      if ((code >= 200 && code < 300) || (operation === 'logout' && code === 401)) {
        mayBeAuthenticated = operation === 'login';
        // Logout must not reopen the dashboard from a subsequent stale status.
        publish(
          operation === 'logout' ? { kind: 'guest', message: '' } : { kind: 'loading', message: 'בודק את החיבור…' },
        );
      } else if (operation === 'logout') {
        publish({ kind: 'logoutFailed', message: 'היציאה לא אומתה. נסו שוב; השליטה הוסתרה.' });
      } else {
        mayBeAuthenticated = false;
        publish({
          kind: 'guest',
          refused: code === 401,
          message:
            code === 429
              ? 'המתינו לפני ניסיון נוסף.'
              : code === 503
                ? 'לא ניתן לשמור את ההתחברות במחשב. בדקו את שירות HomeHub.'
                : code === 401
                  ? 'שם החשבון או מפתח הגישה אינם נכונים.'
                  : 'הכניסה נכשלה.',
        });
      }
    } catch {
      // A lost login response may nevertheless have established a session.
      mayBeAuthenticated = true;
      publish(
        operation === 'logout'
          ? { kind: 'logoutFailed', message: 'היציאה לא אומתה. נסו שוב; השליטה הוסתרה.' }
          : { kind: 'unavailable', canLogout: true, message: 'תוצאת הכניסה אינה ידועה. בודק את החיבור…' },
      );
    } finally {
      busy = false;
    }
    if (view.kind === 'loading' || view.kind === 'unavailable') await refresh();
    return true;
  }
  return {
    refresh,
    action,
    tick: () => (['authenticated', 'unavailable', 'loading'].includes(view.kind) ? refresh() : Promise.resolve()),
    suspend() {
      suspended = true;
      invalidateRead();
      io.render({ kind: 'suspended', message: '' });
    },
    async resume() {
      suspended = false;
      if (busy || view.kind === 'logoutFailed') {
        io.render(view);
        return;
      }
      publish({ kind: 'loading', message: 'בודק את החיבור…' });
      await refresh();
    },
  };
}
