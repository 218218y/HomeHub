import { createServer, request } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

function equal(candidate, secret) {
  if (typeof candidate !== 'string' || candidate.length !== secret.length) return false;
  const input = Buffer.from(candidate);
  const known = Buffer.from(secret);
  return input.length === known.length && timingSafeEqual(input, known);
}

export function rpc(socketPath, token, command, args = [], timeout = 240000) {
  return new Promise((resolve, reject) => {
    const input = JSON.stringify({ command, args });
    const req = request({
      socketPath, method: 'POST', path: '/rpc', agent: false,
      headers: { Authorization: token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(input) },
      signal: AbortSignal.timeout(timeout),
    }, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 512000) response.destroy(new Error('Unexpected supervisor response'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (response.statusCode === 200) resolve(value);
          else reject(Object.assign(new Error(value.error || 'Supervisor request failed'), {
            status: response.statusCode, errorCode: value.errorCode, errorId: value.errorId,
          }));
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(input);
  });
}

export function rpcServer(operator, web, handler, reportFailure = error => ({
  error: error?.expose ? error.message : 'Operation failed. Consult Manage.cmd events.',
})) {
  return createServer(async (req, res) => {
    function send(status, value) {
      res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify(value));
    }
    const authorization = req.headers.authorization;
    const mode = equal(authorization, operator) ? 'operator' : equal(authorization, web) ? 'web' : null;
    if (req.method !== 'POST' || req.url !== '/rpc' || !mode) return send(403, { error: 'Forbidden' });
    const length = Number(req.headers['content-length']);
    if (!Number.isInteger(length) || length < 2 || length > 16384) return send(413, { error: 'Invalid request size' });
    let command, args;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      ({ command, args } = JSON.parse(Buffer.concat(chunks).toString('utf8')));
    } catch { return send(400, { error: 'Invalid request' }); }
    if (typeof command !== 'string' || !Array.isArray(args) || args.length > 8 ||
        args.some(value => typeof value !== 'string' || value.length > 1600)) return send(400, { error: 'Invalid request' });
    try {
      return send(200, await handler(command, args, mode));
    } catch (error) {
      return send(409, await reportFailure(error, command,
        command === 'queue-operation' || command === 'queue-operation-keyed' ? args[1] : args[0]));
    }
  });
}
