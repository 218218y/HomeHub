// How the Hub asks the services of this computer for a card of the home page, and what it accepts from both sides.
import { Readable } from 'node:stream';
import type { IncomingMessage as RequestMessage, ServerResponse as Reply } from 'node:http';
import { cameraInventoryPath, projectCameraShortcut } from './frontend/camera-shortcut-contract.mts';

export type SendJson = (res: Reply, code: number, value: unknown) => void;

// Only fixed loopback endpoints. Never forward incoming headers, cookies,
// redirects or arbitrary URLs. Credentials live only within one exchange.
const MAX_RESPONSE = 1024 * 1024;

// Node fetch returns a node:stream/web stream. The DOM declarations disagree
// with Node on the optional value of the terminal read result.
export function mediaStream(body: NonNullable<Response['body']>) {
  return Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>);
}
async function boundedBody(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing response');
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('Response too large');
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function incoming(req: RequestMessage, limit: number = 1024) {
  if (
    req.headers['content-type'] !== 'application/json' ||
    req.headers['transfer-encoding'] ||
    !/^\d{1,6}$/.test(req.headers['content-length'] ?? '') ||
    Number(req.headers['content-length']) > limit
  )
    throw new Error('Invalid request');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('Invalid request');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
export async function upstreamJson(response: Response) {
  if (!/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new Error('Invalid response');
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await boundedBody(response, MAX_RESPONSE)));
}

export async function readCameraShortcut(upstream: string, id: string, signal: AbortSignal) {
  const response = await fetch(upstream + cameraInventoryPath(id), { signal, redirect: 'error' });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Camera inventory unavailable');
  }
  const value = projectCameraShortcut(id, await upstreamJson(response));
  signal.throwIfAborted();
  return value;
}

export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
