const codecs = [
  'avc1.640029', 'avc1.64002A', 'avc1.640033', 'hvc1.1.6.L153.B0',
  'mp4a.40.2', 'mp4a.40.5', 'flac', 'opus',
];
const maxPendingBytes = 8 * 1024 * 1024;
const bufferSeconds = 8;
const liveMargin = 0.65;
const maxLatency = 3;
const seekInterval = 5000;

export function mseFailureReason(message) {
  if (typeof message !== 'string') return undefined;
  if (/^mse:\s*streams:.*\b401 Unauthorized\b/i.test(message)) return 'engineAuthorization';
  if (/\b(?:read|write) udp\b.*(?:timeout|deadline|unreachable)/i.test(message)) return 'transport';
  if (/codec|format/i.test(message)) return 'format';
}

export function createMsePlayer(Source, layer, path, visible, failed, direct = false) {
  const video = document.createElement('video');
  video.playsInline = true;
  video.muted = true;
  const media = new Source();
  const address = new URL(path, location.href);
  address.protocol = address.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = direct ? null : new WebSocket(address);
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  let sourceBuffer, objectUrl, closed, requested;
  let desiredAlignment = true;
  let lastSeek = -Infinity;
  let pending = [];
  let pendingBytes = 0;
  let quotaTrim = false;
  const margin = direct ? 0.24 : liveMargin;

  function ondisconnect() {
    if (closed) return;
    closed = true;
    listeners.abort();
    socket?.close();
    pending = [];
    video.pause();
    video.srcObject = null;
    video.removeAttribute('src');
    video.load();
    video.remove();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }

  function drain() {
    if (closed || !sourceBuffer || sourceBuffer.updating || media.readyState !== 'open') return;
    try {
      const ranges = video.buffered;
      const latest = ranges.length - 1;
      if (latest >= 0) {
        const end = ranges.end(latest);
        const start = ranges.start(latest);
        const time = video.currentTime;
        const onscreen = visible();
        // Do not chase the live edge in the background or interrupt an in-flight seek.
        if (onscreen && !video.seeking && (desiredAlignment || performance.now() - lastSeek >= seekInterval)) {
          if (end - start >= margin && (time < start || time > end || end - time > maxLatency)) {
            video.currentTime = Math.max(start, end - margin);
            lastSeek = performance.now();
          }
          desiredAlignment = false;
        }
        const keep = quotaTrim ? 3 : bufferSeconds;
        const trimTo = onscreen ? Math.min(end - keep, video.currentTime - 1) : end - keep;
        if (trimTo - ranges.start(0) >= 2) {
          sourceBuffer.remove(0, trimTo);
          return;
        }
      }
      if (!pending.length) return;
      try {
        sourceBuffer.appendBuffer(pending[0]);
        pendingBytes -= pending.shift().byteLength;
        quotaTrim = false;
      } catch (error) {
        if (error.name !== 'QuotaExceededError' || quotaTrim) throw error;
        quotaTrim = true;
        drain();
      }
    } catch {
      failed();
    }
  }

  function negotiate() {
    if (requested || media.readyState !== 'open' || socket.readyState !== WebSocket.OPEN) return;
    requested = true;
    const supported = codecs.filter(codec => Source.isTypeSupported('video/mp4; codecs="' + codec + '"'));
    socket.send(JSON.stringify({ type: 'mse', value: supported.join() }));
  }

  function addBuffer(type) {
    if (sourceBuffer || !type) throw new Error('Missing video format');
    if (!Source.isTypeSupported(type)) throw new DOMException('Unsupported camera format', 'NotSupportedError');
    sourceBuffer = media.addSourceBuffer(type);
    sourceBuffer.addEventListener('updateend', drain, options);
    sourceBuffer.addEventListener('error', failed, options);
  }

  function append(data) {
    if (!sourceBuffer || pendingBytes + data.byteLength > maxPendingBytes) return failed();
    pending.push(data);
    pendingBytes += data.byteLength;
    drain();
  }

  async function receive() {
    try {
      const response = await fetch(path, options);
      if (!response.ok) throw new Error('Camera session unavailable');
      if (closed) return;
      addBuffer(response.headers.get('Content-Type'));
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done || closed) break;
          append(value);
        }
      } finally {
        reader.releaseLock();
      }
      if (!closed) failed();
    } catch (error) {
      if (!closed) failed(error.name === 'NotSupportedError' ? 'format' : undefined);
    }
  }

  if (socket) {
    socket.binaryType = 'arraybuffer';
    socket.addEventListener('open', negotiate, options);
    socket.addEventListener('close', failed, options);
  }
  media.addEventListener('sourceopen', () => {
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = undefined;
    }
    if (direct) void receive();
    else negotiate();
  }, options);
  socket?.addEventListener('message', event => {
    if (typeof event.data === 'string') {
      try {
        const message = JSON.parse(event.data);
        if (message.type === 'error') return failed(mseFailureReason(message.value));
        if (message.type !== 'mse' || sourceBuffer) return;
        addBuffer(message.value);
      } catch (error) {
        failed(error.name === 'NotSupportedError' ? 'format' : undefined);
      }
      return;
    }
    append(event.data);
  }, options);

  if (Source === window.ManagedMediaSource) {
    video.disableRemotePlayback = true;
    video.srcObject = media;
  } else {
    objectUrl = URL.createObjectURL(media);
    video.src = objectUrl;
  }
  layer.append(video);
  void video.play().catch(() => {});

  return {
    video,
    ondisconnect,
    resume() {
      desiredAlignment = true;
      drain();
      if (video.paused) void video.play().catch(() => {});
    },
  };
}
