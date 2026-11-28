export default async function* report(source) {
  for await (const event of source) {
    if (event.type !== 'test:summary' || event.data.file !== undefined) continue;
    const { counts, duration_ms: durationMs, success } = event.data;
    yield JSON.stringify({ format: 1, tool: 'node:test', version: process.version, counts, durationMs, success }) + '\n';
  }
}
