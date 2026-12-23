// @ts-check
// Served as a standalone ES module before login and in Camera. Keep this file
// independent of application state, React and authenticated bundles.
export const readerSource = import.meta.url;

/** @param {Response} response @param {AbortSignal} signal @param {number} limit
 * @param {boolean} [legacy] @returns {Promise<unknown>} */
export async function readJson(response, signal, limit, legacy = false) {
  const reader = response.body?.getReader();
  if (!reader) {
    signal.throwIfAborted();
    if (legacy) return null;
    throw new Error('Missing JSON reply');
  }
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  try {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid JSON limit');
    if (!legacy && !/^application\/(?:[\w.-]+\+)?json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? ''))
      throw new Error('Invalid JSON reply type');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    signal.addEventListener('abort', cancel, { once: true });
    let size = 0,
      text = '';
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new RangeError('JSON reply exceeds its size limit');
      try {
        text += decoder.decode(value, { stream: true });
      } catch (error) {
        if (legacy) return null;
        throw error;
      }
    }
    try {
      return JSON.parse(text + decoder.decode());
    } catch (error) {
      if (legacy) return null;
      throw error;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

/** @param {number} status @param {unknown} value */
export function lostRole(status, value) {
  if (!value || typeof value !== 'object') return;
  if (status === 401 && 'error' in value && typeof value.error === 'string') return 'unknown';
  if (status === 200 && 'role' in value && value.role === 'view') return 'view';
}
