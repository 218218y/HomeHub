import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

export default async function* report(source) {
  const passed = [];
  for await (const event of source) {
    if (event.type === 'test:pass' && event.data.details?.type === 'test' && !event.data.skip && !event.data.todo) {
      const { entryFile, file, name } = event.data;
      if (entryFile || file)
        passed.push([
          relative(root, entryFile || file)
            .split(sep)
            .join('/'),
          name,
        ]);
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
