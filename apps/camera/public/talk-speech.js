// What a conversation sends to the camera: the form of the sound, and the queue of its frames.

const format = /** @type {const} */ ({
  codec: 'opus',
  sampleRate: 48000,
  numberOfChannels: 1,
  bitrate: 32000,
  opus: { format: 'opus', frameDuration: 20000, application: 'lowdelay' },
});
const widebandFormat = /** @type {const} */ ({
  codec: 'opus',
  sampleRate: 16000,
  numberOfChannels: 1,
  bitrate: 16000,
  opus: { format: 'opus', frameDuration: 40000, application: 'voip', signal: 'voice' },
});

/** The form of the sound that one camera takes. @param {{talkPCMA?: boolean, talkWideband?: boolean}} [features] */
export function speechShape(features) {
  const pcma = features?.talkPCMA === true;
  const encoder = features?.talkWideband ? widebandFormat : format;
  const sampleRate = pcma ? 8000 : encoder.sampleRate;
  const frameDuration = pcma ? 40000 : encoder.opus.frameDuration;
  const frameMs = frameDuration / 1000;
  return {
    pcma,
    encoder,
    sampleRate,
    frameDuration,
    frameMs,
    samplesPerFrame: (sampleRate * frameMs) / 1000,
    /** The laboratory asks for a frame length; most cameras take only their own. @param {number} asked */
    probeMs: asked => (pcma || encoder === widebandFormat ? frameMs : asked),
  };
}

// Convert signed PCM16 to G.711 A-law, one byte per mono sample.
/** @param {Float32Array} samples */
export function encodeALaw(samples) {
  return Uint8Array.from(samples, sample => {
    const pcm = Math.max(-32768, Math.min(32767, Math.round(sample * 32768)));
    const magnitude = pcm < 0 ? -pcm - 1 : pcm;
    const segment = Math.max(0, 24 - Math.clz32(magnitude));
    const step = (magnitude >> Math.max(4, segment + 3)) & 15;
    return ((segment << 4) | step) ^ (pcm < 0 ? 0x55 : 0xd5);
  });
}

/** @param {Uint8Array} data */
export const encoded = data => btoa(String.fromCharCode(...data));

export const maximumQueuedMs = 240;

/**
 * @param {(packets: string[]) => Promise<{dropped?: unknown, metrics?: unknown} | undefined>} send
 * @param {() => void} fail
 */
export function speechQueue(send, fail, now = () => performance.now(), frameMs = 20) {
  const batchMinimum = 80 / frameMs;
  const queueLimit = maximumQueuedMs / frameMs;
  /** @type {{encoded: string, at: number}[]} */
  const pending = [];
  const stats = {
    submitted: 0,
    acknowledged: 0,
    browserDropped: 0,
    workerDropped: 0,
    peakQueueMs: 0,
    peakReplyMs: 0,
    lastReplyMs: 0,
  };
  let sending = false;
  let closed = false;
  /** @type {unknown} */
  let worker;

  /** @param {number} at */
  function prune(at) {
    while (pending[0] && (pending.length > queueLimit || at - pending[0].at >= maximumQueuedMs)) {
      pending.shift();
      stats.browserDropped++;
    }
  }

  function flush() {
    if (closed || sending) return;
    const at = now();
    prune(at);
    const oldest = pending[0];
    if (!oldest || pending.length < batchMinimum) return;
    stats.peakQueueMs = Math.max(stats.peakQueueMs, Math.round(at - oldest.at));
    const packets = pending.splice(0).map(frame => frame.encoded);
    sending = true;
    stats.submitted += packets.length;
    void send(packets).then(
      result => {
        stats.acknowledged += packets.length;
        stats.lastReplyMs = Math.max(0, Math.round(now() - at));
        stats.peakReplyMs = Math.max(stats.peakReplyMs, stats.lastReplyMs);
        const dropped = Number.isInteger(result?.dropped) ? Number(result?.dropped) : 0;
        if (dropped > 0) stats.workerDropped += dropped;
        worker = result?.metrics ?? worker;
        sending = false;
        flush();
      },
      () => {
        if (!closed) fail();
      },
    );
  }

  return {
    /** @param {string} encoded */
    push(encoded, ageMs = 0) {
      if (closed) return;
      const at = now();
      pending.push({ encoded, at: at - ageMs });
      prune(at);
      flush();
    },
    close() {
      closed = true;
      pending.length = 0;
    },
    stats: () => ({ ...stats, worker }),
  };
}
