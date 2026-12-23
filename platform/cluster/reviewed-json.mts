import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';

export async function reviewedJson(path: string, digest: string, label: string, limit: number): Promise<unknown> {
  if (!(await lstat(path)).isFile()) throw new Error('Select a regular ' + label.toLowerCase() + ' file');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of createReadStream(path, { end: limit })) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error(label + ' file exceeds its size limit');
    chunks.push(chunk);
  }
  const file = Buffer.concat(chunks);
  if (createHash('sha256').update(file).digest('hex') !== digest.toLowerCase())
    throw new Error(label + ' file changed after review');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file));
}
