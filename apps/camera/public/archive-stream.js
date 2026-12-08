// A frame can cross any number of HTTP chunks. Allocate a split payload once,
// rather than repeatedly copying its entire accumulated prefix. Complete frames
// are views of the input; media within a transport chunk is appended as a batch.
export async function* mediaChunks(body, framed, completion, receiptLimit, separateInit, errors) {
  const invalid = () => new Error(errors.clipIncomplete);
  const header = new Uint8Array(5);
  const view = new DataView(header.buffer);
  const decoder = new TextDecoder();
  let headerBytes = 0, kind, size, payload, filled = 0, finished = false;
  for await (const chunk of body) {
    completion.bytes = (completion.bytes ?? 0) + chunk.length;
    if (!framed) { yield chunk; continue; }
    let cursor = 0, length = 0, failure;
    const parts = [];
    while (cursor < chunk.length) {
      if (finished) throw invalid();
      if (headerBytes < 5) {
        const count = Math.min(5 - headerBytes, chunk.length - cursor);
        header.set(chunk.subarray(cursor, cursor + count), headerBytes);
        headerBytes += count;
        cursor += count;
        if (headerBytes < 5) break;
        kind = header[0];
        size = view.getUint32(1);
        const valid = kind === 77 ? size > 0 && size <= 4 * 1024 * 1024
          : kind === 65 ? size > 0 && size <= receiptLimit && completion.report === undefined
          : kind === 68 ? size === 0
          : kind === 88 ? size <= 10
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
        let report;
        try { report = JSON.parse(decoder.decode(bytes)); } catch { throw invalid(); }
        if (!report || typeof report !== 'object' || Array.isArray(report)) throw invalid();
        completion.report = report;
      } else if (kind === 88) {
        const next = size ? decoder.decode(bytes) : '';
        if (size && (!/^[1-9]\d{0,9}$/.test(next) || Number(next) > 0xffffffff)) throw invalid();
        finished = true;
        completion.terminal = 'complete';
        completion.next = next ? Number(next) : undefined;
      } else {
        finished = true;
        completion.terminal = 'producer-error';
        failure = decoder.decode(bytes);
      }
    }
    if (parts.length === 1) yield parts[0];
    else if (length) {
      const media = new Uint8Array(length);
      let offset = 0;
      for (const part of parts) { media.set(part, offset); offset += part.length; }
      yield media;
    }
    if (failure) throw Object.assign(new Error(errors[failure] ?? errors.clipIncomplete), { code: failure });
  }
  if (framed && (!finished || headerBytes)) throw invalid();
}
