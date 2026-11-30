import { createServer, request } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

type Access = 'operator' | 'web';
type Failure = { error: string; errorCode?: string; errorId?: string };
type Request = { command: string; args: string[] };
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
function equal(candidate: unknown, secret: string) {
  if (typeof candidate !== 'string' || candidate.length !== secret.length) return false;
  const input = Buffer.from(candidate);
  const known = Buffer.from(secret);
  return input.length === known.length && timingSafeEqual(input, known);
}

function validRequest(value: unknown): value is Request {
  return object(value) && typeof value.command === 'string' && Array.isArray(value.args) &&
    value.args.length <= 8 && value.args.every(arg => typeof arg === 'string' && arg.length <= 1600);
}

export function rpc(socketPath: string, token: string, command: string, args: string[] = [], timeout = 240000) {
  return new Promise<unknown>((resolve, reject) => {
    const input = JSON.stringify({ command, args });
    const req = request({
      socketPath, method: 'POST', path: '/rpc', agent: false,
      headers: { Authorization: token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(input) },
      signal: AbortSignal.timeout(timeout),
    }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 512000) response.destroy(new Error('Unexpected supervisor response'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        try {
          const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (response.statusCode === 200) resolve(value);
          else {
            const error = object(value) ? value : {};
            reject(Object.assign(new Error(typeof error.error === 'string' ? error.error : 'Supervisor request failed'), {
              status: response.statusCode,
              errorCode: typeof error.errorCode === 'string' ? error.errorCode : undefined,
              errorId: typeof error.errorId === 'string' ? error.errorId : undefined,
            }));
          }
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(input);
  });
}

export function rpcServer(operator: string, web: string,
  handler: (command: string, args: string[], mode: Access) => unknown,
  reportFailure: (error: unknown, command: string, component: string | undefined) => Failure | Promise<Failure> =
    error => ({ error: error instanceof Error && 'expose' in error && error.expose
      ? error.message : 'Operation failed. Consult Manage.cmd events.' }),
) {
  return createServer(async (req, res) => {
    function send(status: number, value: unknown) {
      res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify(value));
    }
    const authorization = req.headers.authorization;
    const mode = equal(authorization, operator) ? 'operator' : equal(authorization, web) ? 'web' : null;
    if (req.method !== 'POST' || req.url !== '/rpc' || !mode) return send(403, { error: 'Forbidden' });
    const length = Number(req.headers['content-length']);
    if (!Number.isInteger(length) || length < 2 || length > 16384) return send(413, { error: 'Invalid request size' });
    let input: unknown;
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch { return send(400, { error: 'Invalid request' }); }
    if (!validRequest(input)) return send(400, { error: 'Invalid request' });
    const { command, args } = input;
    try {
      return send(200, await handler(command, args, mode));
    } catch (error) {
      return send(409, await reportFailure(error, command,
        ['queue-operation', 'queue-operation-keyed', 'queue-operation-clock'].includes(command) ? args[1] : args[0]));
    }
  });
}
