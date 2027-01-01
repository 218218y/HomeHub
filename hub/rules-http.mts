import type { IncomingMessage, ServerResponse } from 'node:http';
import { cameraSettings, ruleDevices, ruleStep, ruleStepInput } from './rule-devices.mts';
import { scheduleResults } from './schedule-results.mts';
import { changeNative, nativeSchedules, scheduleChange } from './native-schedules.mts';
import { homeRule, isRuleApp } from './home-rules-contract.mts';
import { object } from './app-requests.mts';
import { incoming } from './shortcut-upstream.mts';

type Json = (res: ServerResponse, code: number, value: unknown) => void;
type Call = (command: string, args: string[], timeout?: number) => Promise<unknown>;

const prefix = '/api/v1/home-rules';
const rule = /^\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(\/run)?$/;
const part = /^\/([a-z]+)\/(devices|schedules|settings|results)(?:\/([a-f0-9]{24}))?$/;

/** The schedules and rules of the home: for its page, and for the supervisor, which carries the rules out. */
export function rulesDoor(origin: string, ports: Readonly<Record<string, number>>, call: Call, json: Json) {
  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const get = req.method === 'GET';
    const client = req.headers['x-homehub-client'];
    const path = url.pathname.slice(prefix.length);
    // Another page in this browser cannot send this header without being asked first, and nobody answers it.
    const fromPage = client === 'home' && (get || req.headers.origin === origin);
    const fromSupervisor = client === 'rules' && !req.headers.origin && !req.headers['sec-fetch-site'];
    if (!fromPage && !fromSupervisor) return json(res, 403, { error: 'forbidden' });
    if (url.search || (!get && req.method !== 'POST')) return json(res, 404, { error: 'notFound' });
    const left = new AbortController();
    res.once('close', () => left.abort());
    const within = (time: number) => AbortSignal.any([left.signal, AbortSignal.timeout(time)]);
    const body = async <T,>(read: (value: unknown) => T, limit = 16384) => {
      try {
        return read(await incoming(req, limit));
      } catch {
        json(res, 400, { error: 'invalidRequest' });
        return undefined;
      }
    };

    if (get && !path) return json(res, 200, await call('home-rules', []));
    if (get && path === '/runs') return json(res, 200, await call('home-rule-runs', [], 15_000));
    if (path === '/step' && !get && fromSupervisor) {
      const input = await body(ruleStepInput);
      if (!input) return;
      const { step, only } = input;
      const port = ports[step.app];
      // A step that has begun is finished even if nobody waits for its outcome any more.
      const signal = AbortSignal.timeout(only === 'do' ? 55_000 : 15_000);
      const outcome = port ? await ruleStep(step, only, 'http://127.0.0.1:' + port, signal) : 'unreachable';
      return json(res, 200, { outcome });
    }
    const [, id, run] = rule.exec(path) ?? [];
    if (id && !get) {
      if (run) return json(res, 200, await call('home-rule-run', [id], 110_000));
      const change = await body(value => {
        if (!object(value) || !Number.isSafeInteger(value.revision)) throw new Error('Invalid rule');
        return { revision: value.revision, value: value.value === null ? null : homeRule(value.value) };
      }, 32768);
      if (!change) return;
      const args = [id, String(change.revision), JSON.stringify(change.value)];
      return json(res, 200, await call('home-rule-change', args, 20_000));
    }
    const [, app, what, key] = part.exec(path) ?? [];
    if (!isRuleApp(app) || !!key !== (what === 'settings')) return json(res, 404, { error: 'notFound' });
    const port = ports[app];
    if (!port) return json(res, 503, { error: 'unavailable' });
    const from = 'http://127.0.0.1:' + port;
    if (get && what === 'devices') return json(res, 200, await ruleDevices(app, from, within(10_000)));
    if (get && key && app === 'camera') return json(res, 200, await cameraSettings(from, key, within(20_000)));
    if (get && what === 'results' && fromSupervisor) {
      const found = await scheduleResults(app, from, within(15_000));
      return json(res, found ? 200 : 404, found ?? { error: 'notFound' });
    }
    if (what !== 'schedules' || app === 'camera') return json(res, 404, { error: 'notFound' });
    if (get) return json(res, 200, await nativeSchedules(app, from, within(15_000)));
    const change = await body(value => scheduleChange(app, value));
    if (change) return json(res, 200, await changeNative(app, from, change, AbortSignal.timeout(30_000)));
  };
}
