import { Transform } from 'node:stream';
import { videoType } from './device-protocol.mts';
import { go2rtcFragments } from './live-recording-mp4.mts';

const frameLimit = 4 * 1024 * 1024;

interface Observer {
  receive: (kind: string, bytes: Buffer) => object | undefined | void;
  close: () => void;
}

// The supported go2rtc releases send a text MSE format, one binary init, then binary samples.
// Forward every upstream byte in order. An unsupported wire or media format
// disables observation without changing the websocket seen by the player.
export function observeGo2rtcMse(recording: Observer) {
  const header = Buffer.alloc(10);
  let headerUsed = 0,
    headerSize = 2,
    remaining: number | undefined,
    opcode: number | undefined,
    message: Buffer | undefined,
    used = 0;
  let mse = false,
    initialized = false,
    disabled = false;
  function finished() {
    if (opcode === 1 && message) {
      let text;
      try {
        text = JSON.parse(message.toString());
      } catch {
        /* Other go2rtc channels are untouched. */
      }
      if (text?.type === 'mse' && typeof text.value === 'string' && videoType.test(text.value)) {
        if (mse) {
          disabled = true;
          recording.close();
          return;
        }
        mse = true;
        recording.receive('F', Buffer.from(text.value, 'ascii'));
      }
    } else if (opcode === 2 && message) {
      if (!initialized) {
        initialized = true;
        return recording.receive('M', message);
      }
      for (const fragment of go2rtcFragments(message)) recording.receive('M', fragment);
    }
  }

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      let offset = 0,
        forward = 0;
      try {
        while (!disabled && offset < chunk.length) {
          if (remaining === undefined) {
            const count = Math.min(headerSize - headerUsed, chunk.length - offset);
            chunk.copy(header, headerUsed, offset, offset + count);
            headerUsed += count;
            offset += count;
            if (headerUsed < headerSize) continue;
            opcode = header[0]! & 15;
            const length = header[1]! & 127;
            if (
              header[0] !== (0x80 | opcode) ||
              header[1]! & 128 ||
              ![1, 2, 8, 9, 10].includes(opcode) ||
              (opcode >= 8 && length > 125)
            )
              throw new Error('Unobserved websocket frame');
            headerSize = length === 126 ? 4 : length === 127 ? 10 : 2;
            if (headerUsed < headerSize) continue;
            const size =
              length === 126 ? header.readUInt16BE(2) : length === 127 ? Number(header.readBigUInt64BE(2)) : length;
            if (size > frameLimit) throw new Error('Unobserved websocket message');
            remaining = size;
            used = 0;
            message =
              size && ((opcode === 1 && size <= 2048) || (opcode === 2 && mse)) ? Buffer.allocUnsafe(size) : undefined;
          }
          const count = Math.min(remaining, chunk.length - offset);
          if (message) chunk.copy(message, used, offset, offset + count);
          offset += count;
          used += count;
          remaining -= count;
          if (remaining) continue;
          const info = finished();
          headerSize = 2;
          headerUsed = 0;
          remaining = message = undefined;
          if (info) {
            // Insert only after a complete upstream frame, including when its
            // header and payload arrived in separate TCP chunks.
            this.push(chunk.subarray(forward, offset));
            forward = offset;
            const text = Buffer.from(JSON.stringify({ type: 'recording-source', value: info }));
            this.push(Buffer.concat([Buffer.from([0x81, text.length]), text]));
          }
        }
      } catch {
        disabled = true;
        message = undefined;
        recording.close();
      }
      callback(null, chunk.subarray(forward));
    },
  });
}
