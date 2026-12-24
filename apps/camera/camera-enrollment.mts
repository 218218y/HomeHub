import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createInterface } from 'node:readline';

const regions = new Set(['cn', 'de', 'i2', 'ru', 'sg', 'us']);

interface Tool {
  worker: ChildProcessWithoutNullStreams;
  done: Promise<Error | null>;
}

interface Attempt {
  key: string;
  controller: AbortController;
  waiting: boolean;
  tool?: Tool;
  lines?: AsyncIterator<string, undefined>;
}

interface Options {
  origin: string;
  send: (res: ServerResponse, status: number, type?: string, body?: string) => unknown;
  start: (target: object, operation: 'xiaomiEnrollment', extra: object, signal: AbortSignal) => Promise<Tool>;
  busy: () => boolean;
  changed: () => Promise<void>;
}

async function readInput(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') return;
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > 4096) return;
    parts.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString());
  } catch {
    return undefined;
  }
}

export function cameraEnrollment({ origin, send, start, busy, changed }: Options) {
  let pending: Attempt | undefined;
  let nextAttempt = 0;

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (req.method !== 'POST' || url.search) return send(res, 405);
    if (req.headers.origin !== origin || req.headers['x-camera-action'] !== 'xiaomi-account') return send(res, 403);
    const json = (value: object, status = 200) => {
      if (!res.destroyed) return send(res, status, 'application/json', JSON.stringify(value));
    };
    const input = await readInput(req);
    if (!input) return json({ error: 'invalidRequest' }, 400);
    if (input.action === 'cancel') {
      if (pending && pending.key === input.key) pending.controller.abort();
      return json({});
    }
    let attempt = pending;
    if (input.action === 'start') {
      const { username, password, region } = input;
      if (
        typeof username !== 'string' ||
        !username.trim() ||
        username.length > 254 ||
        typeof password !== 'string' ||
        !password ||
        password.length > 256 ||
        !regions.has(region)
      ) {
        return json({ error: 'invalidRequest' }, 400);
      }
      if (busy() || pending || Date.now() < nextAttempt) return json({ error: 'cameraBusy' }, 429);
      attempt = pending = { key: randomUUID(), controller: new AbortController(), waiting: false };
      nextAttempt = Date.now() + 30000;
    } else if (
      input.action !== 'answer' ||
      !attempt?.waiting ||
      attempt.key !== input.key ||
      typeof input.code !== 'string' ||
      !/^[0-9a-zA-Z]{1,16}$/.test(input.code)
    ) {
      return json({ error: 'invalidRequest' }, 400);
    }
    attempt.waiting = false;
    const cancelled = () => attempt.controller.abort();
    res.once('close', cancelled);
    try {
      if (input.action === 'start') {
        const signal = AbortSignal.any([attempt.controller.signal, AbortSignal.timeout(120000)]);
        const tool = await start(
          {},
          'xiaomiEnrollment',
          {
            enrollment: { username: input.username, password: input.password, region: input.region },
          },
          signal,
        );
        attempt.tool = tool;
        const lines = createInterface({ input: tool.worker.stdout, crlfDelay: Infinity });
        attempt.lines = lines[Symbol.asyncIterator]();
        void tool.done.finally(() => {
          lines.close();
          if (pending === attempt) pending = undefined;
        });
      } else {
        attempt.tool!.worker.stdin.write(JSON.stringify({ code: input.code }) + '\n');
      }
      const { value } = await attempt.lines!.next();
      if (!value || value.length > 180000) throw new Error('profileSignIn');
      const reply = JSON.parse(value);
      if (reply.state === 'connected') {
        const error = await attempt.tool!.done;
        if (error) throw error;
        await changed();
        return json({ state: 'connected' });
      }
      if (
        reply.state === 'verify' ||
        (reply.state === 'captcha' && /^data:image\/(?:png|jpeg|gif);base64,[a-zA-Z0-9+/=]+$/.test(reply.image ?? ''))
      ) {
        attempt.waiting = true;
        return json({ state: reply.state, key: attempt.key, ...(reply.state === 'captcha' && { image: reply.image }) });
      }
      throw new Error('profileSignIn');
    } catch {
      attempt.controller.abort();
      if (!attempt.tool && pending === attempt) pending = undefined;
      return json({ error: 'profileSignIn' }, 503);
    } finally {
      res.removeListener('close', cancelled);
    }
  }

  return { handle, active: () => Boolean(pending), stop: () => pending?.controller.abort() };
}
