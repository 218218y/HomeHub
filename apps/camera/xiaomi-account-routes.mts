// The Xiaomi accounts of this computer. One operation touches the saved accounts at a time: a person's
// request, a sign-in with a code, or the refresh in the background.
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { nextXiaomiAccount } from './camera-account-freshness.mts';
import { cameraEnrollment } from './camera-enrollment.mts';
import { runTool, startTool, stopWorkers, type ToolOperation } from './device-tool.mts';
import { dataDirectory } from './runtime-paths.mts';
import { origin, send } from './server-profile.mts';

const refreshPollMs = 40 * 1000;
const savedAccountFile = new URL('camera-xiaomi.dpapi', dataDirectory);
const operations = new Map<string | undefined, ToolOperation>([
  ['preview', 'xiaomiDiscovery'],
  ['import', 'xiaomiImport'],
  ['refresh', 'xiaomiRefresh'],
]);

/** `changed` is told when the saved accounts may list other cameras. */
export function xiaomiAccountRoutes(changed: () => Promise<void>) {
  let task: Promise<unknown> | undefined;
  let timers: NodeJS.Timeout[] = [];
  const nextRequest = new Map<string, number>();
  const enrollment = cameraEnrollment({ origin, send, start: startTool, busy: () => Boolean(task), changed });

  async function refreshSaved() {
    if (task || enrollment.active()) return;
    task = (async () => {
      if (
        !(await stat(savedAccountFile).then(
          file => file.isFile(),
          () => false,
        ))
      )
        return;
      const reply = await runTool({}, 'xiaomiStatus', {}, AbortSignal.timeout(6000));
      const status = JSON.parse(reply.toString());
      const xiaomiAccount = nextXiaomiAccount(status.saved);
      if (xiaomiAccount) {
        await runTool({}, 'xiaomiRefresh', { xiaomiAccount }, AbortSignal.timeout(32000));
        await changed();
      }
    })();
    try {
      await task;
    } catch {
      /* Keep the last account inventory after an unsuccessful background refresh. */
    } finally {
      task = undefined;
    }
  }

  async function accountRequest(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (url.search) return send(res, 400);
    const [, , , action, account, savedAction] = url.pathname.split('/');
    const json = (value: unknown, status = 200) => send(res, status, 'application/json', JSON.stringify(value));
    if (req.method === 'GET' && !action) {
      try {
        const reply = await runTool({}, 'xiaomiStatus', {}, AbortSignal.timeout(6000));
        return json(JSON.parse(reply.toString()));
      } catch {
        return json({ error: 'profileUnavailable' }, 503);
      }
    }
    const logout = account && !savedAction;
    const operation = logout ? 'xiaomiLogout' : operations.get(savedAction ?? action);
    if (req.method !== (logout ? 'DELETE' : 'POST') || !operation) return send(res, 405);
    if (req.headers.origin !== origin || req.headers['x-camera-action'] !== 'xiaomi-account') return send(res, 403);
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) return send(res, 400);
    if (task || enrollment.active() || Date.now() < (nextRequest.get(operation) ?? 0))
      return json({ error: 'cameraBusy' }, 429);
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    res.once('close', disconnect);
    // Once accepted, finish removing the saved credential and releasing its
    // workers even if the confirmation dialog closes before the reply.
    const signal = logout
      ? AbortSignal.timeout(8000)
      : AbortSignal.any([controller.signal, AbortSignal.timeout(32000)]);
    const request = runTool({}, operation, account ? { xiaomiAccount: account } : {}, signal);
    task = request;
    try {
      const reply = await request.finally(() => (logout ? stopWorkers(account) : undefined));
      const result = JSON.parse(reply.toString());
      if (operation !== 'xiaomiDiscovery') await changed();
      if (!res.destroyed) return json(result);
    } catch (error) {
      const { message } = error as Error;
      const code = ['profileSignIn', 'invalidRequest', 'timedOut'].includes(message) ? message : 'profileUnavailable';
      if (!res.destroyed) return json({ error: code }, code === 'invalidRequest' ? 409 : 503);
    } finally {
      nextRequest.set(operation, Date.now() + 15000);
      task = undefined;
      res.removeListener('close', disconnect);
    }
  }

  return {
    /** Answers a request about the accounts; false when the address is another one. */
    async handle(req: IncomingMessage, res: ServerResponse, url: URL) {
      if (url.pathname === '/api/xiaomi-account/signin') await enrollment.handle(req, res, url);
      else if (
        /^\/api\/xiaomi-account(?:\/(?:preview|import|refresh|saved\/[a-f0-9]{64}(?:\/refresh)?))?$/.test(url.pathname)
      )
        await accountRequest(req, res, url);
      else return false;
      return true;
    },
    start() {
      timers = [setTimeout(refreshSaved, 1000).unref(), setInterval(refreshSaved, refreshPollMs).unref()];
    },
    stop() {
      timers.forEach(clearTimeout);
      enrollment.stop();
    },
  };
}
