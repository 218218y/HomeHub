// A frame can cross any number of HTTP chunks. Allocate a split payload once,
// rather than repeatedly copying its entire accumulated prefix. Complete frames
// are views of the input; media within a transport chunk is appended as a batch.
/** @typedef {{bytes?: number, report?: Record<string, unknown>, downloadable?: boolean, terminal?: 'complete' | 'producer-error', next?: number | undefined}} Completion */
/**
 * @param {AsyncIterable<Uint8Array<ArrayBuffer>>} body
 * @param {boolean} framed
 * @param {Completion} completion
 * @param {number} receiptLimit
 * @param {boolean} separateInit
 * @param {Readonly<Record<string, string>>} errors
 * @returns {AsyncGenerator<Uint8Array<ArrayBuffer>>}
 */
export async function* mediaChunks(body, framed, completion, receiptLimit, separateInit, errors) {
  const invalid = () => new Error(errors.clipIncomplete);
  const header = new Uint8Array(5);
  const view = new DataView(header.buffer);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  /** @param {Uint8Array<ArrayBuffer>} bytes */
  function decode(bytes) {
    try {
      return decoder.decode(bytes);
    } catch {
      throw invalid();
    }
  }
  let headerBytes = 0,
    kind = 0,
    size = 0,
    filled = 0,
    finished = false;
  /** @type {Uint8Array<ArrayBuffer> | undefined} */
  let payload;
  for await (const chunk of body) {
    completion.bytes = (completion.bytes ?? 0) + chunk.length;
    if (!framed) {
      yield chunk;
      continue;
    }
    let cursor = 0,
      length = 0,
      failure;
    const parts = [];
    while (cursor < chunk.length) {
      if (finished) throw invalid();
      if (headerBytes < 5) {
        const count = Math.min(5 - headerBytes, chunk.length - cursor);
        header.set(chunk.subarray(cursor, cursor + count), headerBytes);
        headerBytes += count;
        cursor += count;
        if (headerBytes < 5) break;
        kind = header[0] ?? 0;
        size = view.getUint32(1);
        const valid =
          kind === 77
            ? size > 0 && size <= 4 * 1024 * 1024
            : kind === 65
              ? size > 0 && size <= receiptLimit && completion.report === undefined
              : kind === 68
                ? size === 0
                : kind === 88
                  ? size <= 10
                  : kind === 69 && size > 0 && size <= 64;
        if (!valid) throw invalid();
      }
      let bytes;
      if (!payload && size <= chunk.length - cursor) {
        bytes = chunk.subarray(cursor, cursor + size);
        cursor += size;
      } else {
        payload ??= new Uint8Array(size);
        const count = Math.min(size - filled, chunk.length - cursor);
        payload.set(chunk.subarray(cursor, cursor + count), filled);
        filled += count;
        cursor += count;
        if (filled < size) break;
        bytes = payload;
      }
      headerBytes = filled = 0;
      payload = undefined;
      if (kind === 77 && separateInit) {
        separateInit = false;
        yield bytes;
      } else if (kind === 77) {
        parts.push(bytes);
        length += size;
      } else if (kind === 68) completion.downloadable = true;
      else if (kind === 65) {
        /** @type {unknown} */
        let report;
        try {
          report = JSON.parse(decode(bytes));
        } catch {
          throw invalid();
        }
        if (!report || typeof report !== 'object' || Array.isArray(report)) throw invalid();
        completion.report = /** @type {Record<string, unknown>} */ (report);
      } else if (kind === 88) {
        const next = size ? decode(bytes) : '';
        if (size && (!/^[1-9]\d{0,9}$/.test(next) || Number(next) > 0xffffffff)) throw invalid();
        finished = true;
        completion.terminal = 'complete';
        completion.next = next ? Number(next) : undefined;
      } else {
        finished = true;
        completion.terminal = 'producer-error';
        failure = decode(bytes);
        if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(failure)) throw invalid();
      }
    }
    if (parts.length === 1 && parts[0]) yield parts[0];
    else if (length) {
      const media = new Uint8Array(length);
      let offset = 0;
      for (const part of parts) {
        media.set(part, offset);
        offset += part.length;
      }
      yield media;
    }
    if (failure)
      throw Object.assign(
        new Error((Object.hasOwn(errors, failure) ? errors[failure] : undefined) ?? errors.clipIncomplete),
        { code: failure },
      );
  }
  if (framed && (!finished || headerBytes)) throw invalid();
}
