import { relative, sep } from 'node:path';
import type { TestEvent } from 'node:test/reporters';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

export default async function* report(source: AsyncIterable<TestEvent>) {
  const passed: [file: string, name: string][] = [];
  for await (const event of source) {
    if (event.type === 'test:pass' && event.data.details?.type === 'test' && !event.data.skip && !event.data.todo) {
      // Node 24 reports the file that was started; its type declarations do not name it yet.
      const { entryFile, file, name }: typeof event.data & { entryFile?: string } = event.data;
      const path = entryFile || file;
      if (path) passed.push([relative(root, path).split(sep).join('/'), name]);
    }
    if (event.type !== 'test:summary' || event.data.file !== undefined) continue;
    const { counts, duration_ms: durationMs, success } = event.data;
    passed.sort((a, b) => a[0].localeCompare(b[0], 'en') || a[1].localeCompare(b[1], 'en'));
    yield (
      JSON.stringify({ format: 2, tool: 'node:test', version: process.version, counts, durationMs, success, passed }) +
      '\n'
    );
  }
}
