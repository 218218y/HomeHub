const codecs = [
  'avc1.640029',
  'avc1.64002A',
  'avc1.640033',
  'hvc1.1.6.L153.B0',
  'mp4a.40.2',
  'mp4a.40.5',
  'flac',
  'opus',
];
const maxPendingBytes = 8 * 1024 * 1024;
const maxAppendBatch = 256 * 1024;
const bufferSeconds = 8;
const liveMargin = 0.65;
const maxLatency = 3;
const seekInterval = 5000;
const deviceFailures = new Set([
  'unsupported',
  'cameraBusy',
  'sessionExpired',
  'cameraUnavailable',
  'profileUnavailable',
  'profileSignIn',
  'timedOut',
  'clipIncomplete',
  'addressRecoveryPending',
  'addressSettingsInvalid',
  'addressSettingsUnreadable',
  'cameraInUse',
  'archiveInUse',
  'transport',
  'addressConflict',
  'deviceAuthentication',
  'deviceAuthResponse',
  'initialFrameTimeout',
  'unverifiedBuild',
  'engineUnavailable',
  'livePeerClosed',
  'liveReadTimeout',
  'liveReadEOF',
  'liveReadFailed',
]);

/** @param {unknown} message @returns {string | undefined} */
export function mseFailureReason(message, direct = false) {
  if (typeof message !== 'string') return undefined;
  if (direct) return deviceFailures.has(message) ? message : undefined;
  if (/^mse:\s*streams:.*\b401 Unauthorized\b/i.test(message)) return 'engineAuthorization';
  // go2rtc 1.10 also reports an incomplete Xiaomi login by the missing credential.
  if (/^mse:\s*streams:\s*xiaomi:\s*missing (?:userId or passToken|serviceToken|ssecurity)\s*$/i.test(message))
    return 'engineAuthorization';
  if (/\b(?:read|write) udp\b.*(?:timeout|deadline|unreachable)/i.test(message)) return 'transport';
  if (/\b(?:dial|read|write) tcp\b.*(?:timeout|deadline|unreachable|refused|reset)/i.test(message)) return 'transport';
  if (/^mse:\s*streams:\s*(?:miss:\s*)?(?:i\/o timeout|timeout|context deadline exceeded)\s*$/i.test(message))
    return 'transport';
  if (/codec|format/i.test(message)) return 'format';
}

/**
 * @param {HTMLVideoElement} video
 * @param {() => boolean} visible
 * @param {() => void} presented
 * @param {(lastPresented: number) => void} stalled
 */
export function observeLiveFrames(video, visible, presented, stalled) {
  const frameCallbacks = typeof video.requestVideoFrameCallback === 'function';
  let stopped = false;
  /** @type {number | undefined} */
  let frameId;
  /** @type {number | undefined} */
  let lastTime;
  let lastPresented = 0;
  let wasVisible = false;
  let live = false;

  /** @param {number} time */
  function report(time) {
    if (!visible() || time === lastTime) return;
    lastTime = time;
    lastPresented = performance.now();
    if (live) return;
    live = true;
    presented();
  }

  /** @param {number} _ @param {VideoFrameCallbackMetadata} metadata */
  function next(_, metadata) {
    if (stopped) return;
    report(metadata.mediaTime);
    if (!stopped) frameId = video.requestVideoFrameCallback(next);
  }

  if (frameCallbacks) frameId = video.requestVideoFrameCallback(next);
  const watchdog = setInterval(() => {
    const visibleNow = visible();
    if (!visibleNow || !wasVisible) lastPresented = performance.now();
    wasVisible = visibleNow;
    if (!visibleNow) return;
    if (!frameCallbacks && !video.paused && !video.seeking && video.videoWidth && video.readyState >= 2) {
      const progress = video.getVideoPlaybackQuality?.().totalVideoFrames ?? video.currentTime;
      if (progress > 0) report(progress);
    }
    if (live && performance.now() - lastPresented >= 3000) {
      live = false;
      stalled(lastPresented);
    }
  }, 1000);
  return {
    verify() {
      live = false;
    },
    stop() {
      stopped = true;
      clearInterval(watchdog);
      if (frameId !== undefined) video.cancelVideoFrameCallback?.(frameId);
    },
  };
}

/**
 * Camera data waits as bytes. A string is a format change, in its place between them.
 * @typedef {Uint8Array<ArrayBuffer> | string} Pending
 * @typedef {{data: Uint8Array<ArrayBuffer>, count: number, bytes: number}} Batch
 */

/** @param {unknown} error */
const errorName = error => /** @type {{name?: string} | undefined} */ (error)?.name;

/**
 * @param {typeof MediaSource} Source
 * @param {HTMLElement} layer
 * @param {string} path
 * @param {() => boolean} visible
 * @param {(reason?: string) => void} failed
 */
export function createMsePlayer(Source, layer, path, visible, failed, direct = false, initialSound = false) {
  /** @type {{generation: string, audio: boolean} | undefined} */
  let recordingSource;
  const video = document.createElement('video');
  video.playsInline = true;
  video.muted = !initialSound;
  const media = new Source();
  const address = new URL(path, location.href);
  address.protocol = address.protocol === 'https:' ? 'wss:' : 'ws:';
  /** @type {WebSocket | undefined} */
  let socket;
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  /** @type {SourceBuffer | undefined} */
  let sourceBuffer;
  /** @type {string | undefined} */
  let objectUrl;
  let closed = false;
  let requested = false;
  let desiredAlignment = true;
  let lastSeek = -Infinity;
  /** @type {Pending[]} */
  const pending = [];
  let pendingBytes = 0;
  /** @type {Batch | undefined} */
  let retryBatch;
  const startedAt = performance.now();
  /** @type {number | undefined} */
  let latestMediaAt;
  /** @type {{connectionMs: number | null, firstMediaMs: number | null, mimeType: string | null, peakPendingBytes: number}} */
  const metrics = { connectionMs: null, firstMediaMs: null, mimeType: null, peakPendingBytes: 0 };
  const margin = direct ? 0.24 : liveMargin;
  const webkit =
    /AppleWebKit/.test(window.navigator?.userAgent ?? '') &&
    !/(Chrome|Chromium|Edg|OPR)/.test(window.navigator?.userAgent ?? '');

  function ondisconnect() {
    if (closed) return;
    closed = true;
    listeners.abort();
    socket?.close();
    pending.length = 0;
    pendingBytes = 0;
    retryBatch = undefined;
    sourceBuffer = undefined;
    video.playbackRate = 1;
    video.pause();
    video.srcObject = null;
    video.removeAttribute('src');
    video.load();
    video.remove();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }

  /** @param {string} [reason] */
  function fail(reason) {
    if (closed) return;
    ondisconnect();
    failed(reason);
  }

  function play() {
    void video.play().catch(error => {
      if (closed || errorName(error) !== 'NotAllowedError') return;
      // Match the upstream player's autoplay recovery without losing video.
      if (!video.muted) {
        video.muted = true;
        video.dispatchEvent(new Event('homehub-auto-muted'));
        void video.play().catch(retryError => {
          if (!closed && errorName(retryError) === 'NotAllowedError')
            video.dispatchEvent(new Event('homehub-play-blocked'));
        });
      } else video.dispatchEvent(new Event('homehub-play-blocked'));
    });
  }

  /** @param {Uint8Array<ArrayBuffer>} first @returns {Batch} */
  function batch(first) {
    const chunks = [first];
    let bytes = first.byteLength;
    for (let chunk = pending[1]; chunk instanceof Uint8Array; chunk = pending[chunks.length]) {
      if (bytes + chunk.byteLength > maxAppendBatch) break;
      chunks.push(chunk);
      bytes += chunk.byteLength;
    }
    const count = chunks.length;
    if (count === 1) return { data: first, count, bytes };
    const data = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) {
      data.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { data, count, bytes };
  }

  /**
   * @param {SourceBuffer} buffer
   * @param {TimeRanges} ranges
   * @param {number} keep
   * @param {number} minimum
   */
  function evict(buffer, ranges, keep, minimum) {
    if (!ranges.length) return false;
    const end = ranges.end(ranges.length - 1);
    const cutoff = Math.min(end - keep, visible() ? video.currentTime - 1 : end);
    if (cutoff - ranges.start(0) < minimum) return false;
    buffer.remove(0, cutoff);
    return true;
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
        const gap = end - time;
        let inRange = false;
        for (let index = 0; index < ranges.length; index++) {
          // At the live edge the next fragment can extend the same range.
          if (time >= ranges.start(index) && time <= ranges.end(index)) {
            inRange = true;
            break;
          }
        }
        // Like go2rtc 1.10, advertise the actual buffered window and recover
        // gently from drift. Keep the bridge's low-latency policy unchanged.
        if (!direct) media.setLiveSeekableRange?.(ranges.start(0), end);
        if (onscreen && !video.seeking && (desiredAlignment || performance.now() - lastSeek >= seekInterval)) {
          const seek =
            !inRange || gap > (direct ? maxLatency : webkit ? 5 : 8) || (desiredAlignment && gap > maxLatency);
          if (seek && end - start >= margin) {
            video.currentTime = Math.max(start, end - margin);
            video.playbackRate = 1;
            lastSeek = performance.now();
          }
          if (end - start >= margin) desiredAlignment = false;
        }
        if (!direct && !webkit) {
          const lag = end - video.currentTime;
          if (!onscreen || video.paused || video.seeking || lag < 1) video.playbackRate = 1;
          else if (lag > 2) video.playbackRate = 1.1;
        }
      }
      if (!retryBatch && evict(sourceBuffer, ranges, bufferSeconds, 2)) return;
      // The marker is ordered with the old and new initialization segments.
      // No SourceBuffer replacement or seek is required.
      let first = pending[0];
      while (!retryBatch && typeof first === 'string') {
        const type = first;
        pending.shift();
        if (type !== metrics.mimeType) {
          if (!Source.isTypeSupported(type) || typeof sourceBuffer.changeType !== 'function') return fail('format');
          sourceBuffer.changeType(type);
          metrics.mimeType = type;
        }
        first = pending[0];
      }
      if (!first) return;
      const next = retryBatch ?? (typeof first === 'string' ? undefined : batch(first));
      if (!next) return;
      const { data, count, bytes } = next;
      try {
        sourceBuffer.appendBuffer(data);
        pending.splice(0, count);
        pendingBytes -= bytes;
        retryBatch = undefined;
      } catch (error) {
        if (errorName(error) !== 'QuotaExceededError') throw error;
        if (retryBatch || !evict(sourceBuffer, ranges, 3, 0.25)) return fail('mediaBuffer');
        // The same ordered bytes stay at the front until remove's updateend.
        retryBatch = next;
      }
    } catch {
      fail('mediaBuffer');
    }
  }

  function negotiate() {
    if (requested || media.readyState !== 'open' || socket?.readyState !== WebSocket.OPEN) return;
    requested = true;
    const supported = codecs.filter(codec => Source.isTypeSupported('video/mp4; codecs="' + codec + '"'));
    socket.send(JSON.stringify({ type: 'mse', value: supported.join() }));
  }

  /** @param {unknown} type */
  function addBuffer(type) {
    if (sourceBuffer || typeof type !== 'string' || !type) throw new Error('Missing video format');
    if (!Source.isTypeSupported(type)) throw new DOMException('Unsupported camera format', 'NotSupportedError');
    sourceBuffer = media.addSourceBuffer(type);
    metrics.mimeType = /^video\/mp4;\s*codecs="[\w., -]+"$/i.test(type) ? type : null;
    sourceBuffer.mode = 'segments';
    sourceBuffer.addEventListener('updateend', drain, options);
    sourceBuffer.addEventListener('error', () => fail('mediaBuffer'), options);
  }

  /** @param {ArrayBuffer | Uint8Array<ArrayBuffer>} data */
  function append(data) {
    if (closed) return;
    const chunk = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (!chunk.byteLength) return;
    if (!sourceBuffer || pendingBytes + chunk.byteLength > maxPendingBytes) return fail('mediaBuffer');
    latestMediaAt = performance.now();
    metrics.firstMediaMs ??= Math.round(latestMediaAt - startedAt);
    pending.push(chunk);
    pendingBytes += chunk.byteLength;
    if (pendingBytes > metrics.peakPendingBytes) metrics.peakPendingBytes = pendingBytes;
    drain();
  }

  function connect() {
    if (closed || socket) return;
    const connection = (socket = new WebSocket(address));
    connection.binaryType = 'arraybuffer';
    connection.addEventListener(
      'open',
      () => {
        metrics.connectionMs = Math.round(performance.now() - startedAt);
        if (!direct) negotiate();
      },
      options,
    );
    connection.addEventListener('close', () => fail('connectionClosed'), options);
    connection.addEventListener(
      'message',
      event => {
        if (typeof event.data === 'string') {
          try {
            const message = JSON.parse(event.data);
            if (message.type === 'error') return fail(mseFailureReason(message.value, direct) ?? 'engineError');
            if (message.type === 'recording-source') {
              const { generation, audio } = message.value ?? {};
              if (/^[a-f0-9-]{36}$/.test(generation ?? '') && typeof audio === 'boolean')
                recordingSource = { generation, audio };
              return;
            }
            if (message.type === 'mse-reconfigure' && direct) {
              if (
                !sourceBuffer ||
                typeof message.value !== 'string' ||
                !/^video\/mp4(?:; codecs="[\w., -]+")?$/i.test(message.value) ||
                pending.length > 4096
              )
                return fail('format');
              pending.push(message.value);
              // The next binary message carries the new initialization segment.
              return;
            }
            if (message.type !== 'mse' || sourceBuffer) return;
            addBuffer(message.value);
          } catch (error) {
            fail(errorName(error) === 'NotSupportedError' ? 'format' : undefined);
          }
          return;
        }
        append(event.data);
      },
      options,
    );
  }

  if (!direct) connect();
  media.addEventListener(
    'sourceopen',
    () => {
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
        objectUrl = undefined;
      }
      if (direct) connect();
      else negotiate();
    },
    options,
  );
  media.addEventListener('sourceclose', () => fail('mediaBuffer'), options);

  if (Source === window.ManagedMediaSource) {
    video.disableRemotePlayback = true;
    video.srcObject = media;
  } else {
    objectUrl = URL.createObjectURL(media);
    video.src = objectUrl;
  }
  layer.append(video);
  play();

  return {
    video,
    metrics,
    get recordingSource() {
      return recordingSource;
    },
    /** @param {number} time */
    mediaAfter(time) {
      return latestMediaAt !== undefined && latestMediaAt > time;
    },
    ondisconnect,
    resume() {
      if (closed) return;
      desiredAlignment = true;
      drain();
      if (video.paused) play();
    },
  };
}
