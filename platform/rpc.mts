import { createServer, request } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

export type Access = 'operator' | 'web';
export type Failure = { error: string; errorCode?: string; errorId?: string };
type Request = { command: string; args: string[] };
const requestLimit = 16384;
const responseLimit = 512000;
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const decoder = new TextDecoder('utf-8', { fatal: true });
function equal(candidate: unknown, secret: string) {
  if (typeof candidate !== 'string' || candidate.length !== secret.length) return false;
  const input = Buffer.from(candidate);
  const known = Buffer.from(secret);
  return input.length === known.length && timingSafeEqual(input, known);
}

function validRequest(value: unknown): value is Request {
  return (
    object(value) &&
    Object.keys(value).length === 2 &&
    typeof value.command === 'string' &&
    /^[a-z][a-z0-9-]{0,63}$/.test(value.command) &&
    Array.isArray(value.args) &&
    value.args.length <= 8 &&
    value.args.every(arg => typeof arg === 'string' && arg.length <= 1600)
  );
}

function encode(value: unknown, limit: number): Buffer {
  const json = JSON.stringify(value);
  if (json === undefined || Buffer.byteLength(json) > limit) throw new Error('Invalid RPC payload');
  return Buffer.from(json);
}

function parse(chunks: Buffer[]): unknown {
  return JSON.parse(decoder.decode(Buffer.concat(chunks)));
}

// Keep the legacy error envelope and HTTP 409 for application failures. A
// diagnostic failure must not escape the async HTTP callback or expose internals.
export async function safelyReportFailure(report: () => Failure | Promise<Failure>): Promise<Failure> {
  try {
    const value: unknown = await report();
    if (!object(value) || typeof value.error !== 'string' || !value.error || value.error.length > 4096) {
      throw new Error('Invalid failure');
    }
    return {
      error: value.error,
      ...(typeof value.errorCode === 'string' &&
        /^[a-zA-Z]{1,64}$/.test(value.errorCode) && { errorCode: value.errorCode }),
      ...(typeof value.errorId === 'string' && /^[a-f0-9]{32}$/.test(value.errorId) && { errorId: value.errorId }),
    };
  } catch {
    return { error: 'Operation failed. Diagnostics are unavailable.', errorCode: 'diagnosticsUnavailable' };
  }
}

export function rpc(socketPath: string, token: string, command: string, args: string[] = [], timeout = 240000) {
  return new Promise<unknown>((resolve, reject) => {
    const envelope = { command, args };
    if (!validRequest(envelope)) throw new Error('Invalid RPC request');
    const input = encode(envelope, requestLimit);
    const req = request(
      {
        socketPath,
        method: 'POST',
        path: '/rpc',
        agent: false,
        headers: { Authorization: token, 'Content-Type': 'application/json', 'Content-Length': input.length },
        signal: AbortSignal.timeout(timeout),
      },
      response => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > responseLimit) response.destroy(new Error('Unexpected supervisor response'));
          else chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('aborted', () => reject(new Error('Incomplete supervisor response')));
        response.on('end', () => {
          try {
            if (!response.complete) throw new Error('Incomplete supervisor response');
            const value = parse(chunks);
            if (response.statusCode === 200) resolve(value);
            else {
              const error = object(value) ? value : {};
              reject(
                Object.assign(new Error(typeof error.error === 'string' ? error.error : 'Supervisor request failed'), {
                  status: response.statusCode,
                  errorCode: typeof error.errorCode === 'string' ? error.errorCode : undefined,
                  errorId: typeof error.errorId === 'string' ? error.errorId : undefined,
                }),
              );
            }
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(input);
  });
}

export function rpcServer(
  operator: string,
  web: string,
  handler: (command: string, args: string[], mode: Access) => unknown,
  reportFailure: (
    error: unknown,
    command: string,
    component: string | undefined,
  ) => Failure | Promise<Failure> = error => ({
    error:
      error instanceof Error && 'expose' in error && error.expose
        ? error.message
        : 'Operation failed. Consult Manage.cmd events.',
  }),
) {
  return createServer(async (req, res) => {
    function send(status: number, body: Buffer) {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': body.length, Connection: 'close' });
      res.end(body);
    }
    function rejectRequest(status: number, error: string) {
      send(status, encode({ error }, responseLimit));
    }
    const authorization = req.headers.authorization;
    const mode = equal(authorization, operator) ? 'operator' : equal(authorization, web) ? 'web' : null;
    if (req.method !== 'POST' || req.url !== '/rpc' || !mode) return rejectRequest(403, 'Forbidden');
    const length = Number(req.headers['content-length']);
    if (!Number.isInteger(length) || length < 2 || length > requestLimit)
      return rejectRequest(413, 'Invalid request size');
    let input: unknown;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > length || size > requestLimit) throw new Error('Invalid request size');
        chunks.push(chunk);
      }
      if (!req.complete || size !== length) throw new Error('Incomplete request');
      input = parse(chunks);
    } catch {
      return rejectRequest(400, 'Invalid request');
    }
    if (!validRequest(input)) return rejectRequest(400, 'Invalid request');
    const { command, args } = input;
    const component = ['queue-operation', 'queue-operation-keyed', 'queue-operation-clock'].includes(command)
      ? args[1]
      : args[0];
    let result: unknown;
    try {
      result = await handler(command, args, mode);
    } catch (error) {
      const failure = await safelyReportFailure(() => reportFailure(error, command, component));
      return send(409, encode(failure, responseLimit));
    }
    let body: Buffer;
    try {
      body = encode(result, responseLimit);
    } catch {
      // The handler already returned. The command may have committed, even
      // though its result cannot be transported. Never advertise a safe retry.
      const error = Object.assign(new Error('Operation response unavailable. Verify the outcome before retrying.'), {
        code: 'RPC_RESPONSE_UNAVAILABLE',
        expose: true,
      });
      const failure = await safelyReportFailure(() => reportFailure(error, command, component));
      return send(409, encode({ ...failure, error: error.message, errorCode: 'responseUnavailable' }, responseLimit));
    }
    return send(200, body);
  });
}
