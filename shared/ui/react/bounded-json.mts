/** Read a bounded JSON reply under the request's existing deadline. */
export async function boundedJson(response: Response, signal: AbortSignal, limit: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing JSON reply');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parts: string[] = [];
  let size = 0;
  try {
    signal.throwIfAborted();
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) throw new Error('Invalid JSON reply type');
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      for (;;) {
        const { value, done } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        size += value.byteLength;
        if (size > limit) throw new Error('JSON reply exceeds its size limit');
        parts.push(decoder.decode(value, { stream: true }));
      }
    } finally { signal.removeEventListener('abort', cancel); }
    parts.push(decoder.decode());
    return JSON.parse(parts.join(''));
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
