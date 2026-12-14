/** @param {{talkPCMA?: boolean}} [features] */
export const supportsLiveTalk = features => Boolean(window.isSecureContext && navigator.mediaDevices?.getUserMedia &&
  window.AudioContext && window.AudioWorkletNode && (features?.talkPCMA || window.AudioData && window.AudioEncoder));

const format = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 32000,
  opus: { format: 'opus', frameDuration: 20000, application: 'lowdelay' } };
const widebandFormat = { codec: 'opus', sampleRate: 16000, numberOfChannels: 1, bitrate: 16000,
  opus: { format: 'opus', frameDuration: 40000, application: 'voip', signal: 'voice' } };
const captureOptions = { audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false };

// Convert signed PCM16 to G.711 A-law, one byte per mono sample.
function encodeALaw(samples) {
  return Uint8Array.from(samples, sample => {
    const pcm = Math.max(-32768, Math.min(32767, Math.round(sample * 32768)));
    const magnitude = pcm < 0 ? -pcm - 1 : pcm;
    const segment = Math.max(0, 24 - Math.clz32(magnitude));
    const step = (magnitude >> Math.max(4, segment + 3)) & 15;
    return ((segment << 4) | step) ^ (pcm < 0 ? 0x55 : 0xd5);
  });
}

// Reserve before the permission prompt; hold until the stop command is acknowledged
// or the native player has been replaced. A second tile must not open its speaker.
export function createTalkCoordinator() {
  let owner;
  return {
    acquire(turn) { if (owner) return false; owner = turn; return true; },
    release(turn) { if (owner === turn) owner = undefined; },
  };
}

const maximumQueuedMs = 240;

export function speechQueue(send, fail, now = () => performance.now(), frameMs = 20) {
  const batchMinimum = 80 / frameMs;
  const queueLimit = maximumQueuedMs / frameMs;
  const pending = [];
  const stats = { submitted: 0, acknowledged: 0, browserDropped: 0, workerDropped: 0, peakQueueMs: 0, peakReplyMs: 0, lastReplyMs: 0 };
  let sending = false;
  let closed = false;
  let worker;

  function prune(at) {
    while (pending.length && (pending.length > queueLimit || at - pending[0].at >= maximumQueuedMs)) {
      pending.shift();
      stats.browserDropped++;
    }
  }

  function flush() {
    if (closed || sending) return;
    const at = now();
    prune(at);
    if (pending.length < batchMinimum) return;
    stats.peakQueueMs = Math.max(stats.peakQueueMs, Math.round(at - pending[0].at));
    const packets = pending.splice(0).map(frame => frame.encoded);
    sending = true;
    stats.submitted += packets.length;
    void send(packets).then(result => {
      stats.acknowledged += packets.length;
      stats.lastReplyMs = Math.max(0, Math.round(now() - at));
      stats.peakReplyMs = Math.max(stats.peakReplyMs, stats.lastReplyMs);
      if (Number.isInteger(result?.dropped) && result.dropped >= 0) stats.workerDropped += result.dropped;
      worker = result?.metrics ?? worker;
      sending = false;
      flush();
    }, () => { if (!closed) fail(); });
  }

  return {
    push(encoded, ageMs = 0) {
      if (closed) return;
      const at = now();
      pending.push({ encoded, at: at - ageMs });
      prune(at);
      flush();
    },
    close() { closed = true; pending.length = 0; },
    stats: () => ({ ...stats, worker }),
  };
}

// Diagnostic metadata only: no microphone samples, device identifiers or URLs.
export function playerAudioState(player) {
  const video = player?.video;
  if (!video) return undefined;
  try {
    const ranges = video.buffered;
    return { muted: video.muted, volume: video.volume, paused: video.paused,
      readyState: video.readyState, currentTime: video.currentTime,
      bufferedEnd: ranges?.length ? ranges.end(ranges.length - 1) : undefined,
      mimeType: player.metrics?.mimeType };
  } catch { return undefined; } // a disposed video must not interrupt speaker cleanup
}

/** @param {{request?: typeof fetch, worklet?: string, signal?: AbortSignal, prepare?: () => boolean}} [options] */
export function bindLiveTalk(camera, status, listen, reconnect, allowed = () => true, coordinator = createTalkCoordinator(), lab = {}, mount = '', options = {}) {
  const { request = fetch, worklet = mount + '/assets/talk-capture.js', signal, prepare = () => false } = options;
  const button = camera.buttons.talk;
  const address = mount + '/api/devices/' + camera.id + '/talk';
  let current;
  let stopping;
  let generation = 0;
  let lastMetrics;
  const message = text => {
    status.textContent = text;
    status.hidden = !text;
  };
  const command = (turn, action, packets) => request(address, {
    method: 'POST',
    keepalive: action === 'stop',
    signal: action === 'stop' ? AbortSignal.timeout(3200) : AbortSignal.any([turn.cancel.signal, AbortSignal.timeout(4500)]),
    headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'talk' },
    body: JSON.stringify({ view: turn.view, lease: turn.lease, generation: turn.generation, action, packets,
      ...(action === 'start' && turn.pcma && { codec: 'pcma' }),
      ...(action === 'start' && turn.probe && { probe: true, frameMs: turn.probe }) }),
  }).then(async response => {
    if (response.ok) {
      const receipt = await response.json().catch(() => undefined);
      // HTTP success alone does not prove that the native worker accepted a command.
      if (receipt?.accepted === true) return receipt;
      throw new Error('invalid talk receipt');
    }
    if (!response.ok && action === 'stop') {
      const error = await response.json().catch(() => ({}));
      throw Object.assign(new Error('speaker stop unconfirmed'), { reconnect: response.status === 410 || error.error === 'cameraUnavailable' });
    }
    await response.body?.cancel();
    if (!response.ok) throw new Error('speaker unavailable');
  });

  function showAction(label, recovery = false) {
    button.title = label;
    button.setAttribute('aria-label', label);
    if (recovery) button.setAttribute('data-recovery', 'true');
    else button.removeAttribute('data-recovery');
  }

  function clearStop(text) {
    coordinator.release(stopping?.reservation);
    stopping = undefined;
    button.removeAttribute('aria-busy');
    showAction('פתח דיבור דו־צדדי');
    message(text);
  }

  async function confirmStop(turn) {
    turn.phase = 'closing';
    turn.attempts++;
    button.setAttribute('aria-busy', 'true');
    showAction('סוגר את הדיבור');
    message('ממתין לסיום פקודת סגירת הרמקול…');
    try {
      const reply = await command(turn, 'stop');
      if (stopping === turn) {
        if (reply?.metrics && lastMetrics) lastMetrics.worker = reply.metrics;
        // A local export/UI failure must not turn an acknowledged stop into
        // a retry or keep the microphone reservation occupied.
        clearStop(turn.message);
        if (reply.probe && turn.probe) {
          try { lab.received?.(reply.probe); } catch { message('השיחה נסגרה; דגימת המעבדה אינה זמינה'); }
        }
      }
    } catch (error) {
      if (stopping !== turn) return;
      if (turn.detached) { clearStop('חיבור הצפייה נסגר; סגירת הרמקול לא אומתה'); return; }
      button.removeAttribute('aria-busy');
      turn.phase = error.reconnect || turn.attempts >= 2 ? 'reconnect' : 'retry';
      if (turn.phase === 'retry') showAction('נסה שוב לסגור את הדיבור', true);
      else showAction('חדש את חיבור המצלמה', true);
      message('המיקרופון נסגר. לא התקבל אישור לעצירת רמקול המצלמה.');
    }
  }

  function stop(text = '', expected = current) {
    if (!expected || current !== expected) return;
    current = undefined;
    expected.cancel.abort();
    button.setAttribute('aria-pressed', 'false');
    showAction('פתח דיבור דו־צדדי');
    // Stop the actual microphone before touching optional/disposed audio nodes.
    // No local teardown exception may prevent the speaker stop request.
    const cleanup = fn => { try { fn(); } catch { /* resource already disposed */ } };
    expected.tracks?.forEach(track => cleanup(() => track.stop()));
    cleanup(() => { if (expected.node) expected.node.port.onmessage = null; });
    cleanup(() => expected.node?.disconnect());
    cleanup(() => expected.source?.disconnect());
    cleanup(() => { if (expected.encoder?.state !== undefined && expected.encoder.state !== 'closed') expected.encoder.close(); });
    cleanup(() => { void expected.context?.close().catch(() => {}); });
    expected.queue.close();
    lastMetrics = { ...expected.queue.stats(), encoderDropped: expected.encoderDropped, captureDropped: expected.captureDropped, peakCaptureMs: expected.peakCaptureMs, capture: expected.captureSettings, returnAudio: { ...expected.returnAudio, player: playerAudioState(expected.player) } };
    window.removeEventListener('blur', loseFocus);
    window.removeEventListener('pagehide', loseFocus);
    window.removeEventListener('offline', loseFocus);
    document.removeEventListener('visibilitychange', hidden);
    clearTimeout(expected.firstBatch);
    if (expected.listening) cleanup(() => listen(false));
    if (!expected.requested) {
      coordinator.release(expected.reservation);
      message(text);
      return;
    }
    const { lease, generation, view, player, probe } = expected;
    stopping = { lease, generation, view, player, probe, reservation: expected.reservation, attempts: 0, message: text };
    stopping.confirmed = confirmStop(stopping);
  }
  const loseFocus = () => stop();
  const hidden = () => { if (document.hidden) stop(); };
  const failed = turn => stop('השיחה נותקה', turn);

  async function start() {
    if (current || stopping || !allowed() || button.disabled || document.hidden || !supportsLiveTalk(camera.features)) return;
    const pcma = camera.features?.talkPCMA === true;
    const encoderFormat = camera.features?.talkWideband ? widebandFormat : format;
    const sampleRate = pcma ? 8000 : encoderFormat.sampleRate;
    const frameDuration = pcma ? 40000 : encoderFormat.opus.frameDuration;
    const frameMs = frameDuration / 1000;
    const samplesPerFrame = sampleRate * frameMs / 1000;
    const turn = { view: camera.owner, player: camera.player, lease: crypto.randomUUID(), generation: ++generation, pcma,
      cancel: new AbortController(), nextSequence: 0, captureDropped: 0, peakCaptureMs: 0, encoderDropped: 0 };
    turn.reservation = {};
    if (!coordinator.acquire(turn.reservation)) { message('יש לסיים את השיחה הקודמת תחילה'); return; }
    turn.queue = speechQueue(packets => {
      clearTimeout(turn.firstBatch);
      return command(turn, 'frames', packets);
    }, () => failed(turn), undefined, frameMs);
    current = turn;
    window.addEventListener('pagehide', loseFocus);
    window.addEventListener('offline', loseFocus);
    document.addEventListener('visibilitychange', hidden);
    button.setAttribute('aria-pressed', 'true');
    showAction('סגור דיבור דו־צדדי');
    message('פותח מיקרופון…');
    try {
      // Enable return audio in the original click activation, not after the
      // permission prompt or speaker ACK. Restore preferences on every exit.
      turn.listening = true;
      listen(true);
      if (turn.cancel.signal.aborted) return;
      turn.player?.resume?.();
      turn.returnAudio = { beforeStart: playerAudioState(turn.player) };
      // Resume during the button activation so it still works after a permission prompt.
      turn.context = new AudioContext({ sampleRate });
      const resume = turn.context.resume();
      void resume.catch(() => {});
      if (!pcma && !(await AudioEncoder.isConfigSupported(encoderFormat)).supported) throw new Error('unsupported audio');
      if (turn.cancel.signal.aborted) return;
      const capture = await navigator.mediaDevices.getUserMedia(captureOptions);
      turn.tracks = capture.getTracks();
      if (turn.cancel.signal.aborted) {
        turn.tracks.forEach(track => track.stop());
        return;
      }
      // The browser permission prompt may temporarily take focus.
      window.addEventListener('blur', loseFocus);
      if (document.hidden || !document.hasFocus()) {
        stop('', turn);
        return;
      }
      const settings = turn.tracks.find(track => track.kind === 'audio')?.getSettings?.() ?? {};
      turn.captureSettings = Object.fromEntries(['echoCancellation', 'noiseSuppression', 'autoGainControl', 'channelCount', 'sampleRate'].filter(key => typeof settings[key] === 'boolean' || typeof settings[key] === 'number').map(key => [key, settings[key]]));
      turn.tracks.forEach(track => track.addEventListener('ended', () => failed(turn), { once: true }));
      await resume;
      await turn.context.audioWorklet.addModule(worklet);
      if (turn.cancel.signal.aborted) return;
      if (!pcma) {
        turn.encoder = new AudioEncoder({
          output(chunk) {
            if (turn.cancel.signal.aborted) return;
            const data = new Uint8Array(chunk.byteLength);
            if (data.length > 640 || chunk.duration !== frameDuration) {
              failed(turn);
              return;
            }
            chunk.copyTo(data);
            // Preserve the age of captured speech across encoder and HTTP queues.
            const age = Math.max(0, (turn.context.currentTime - (chunk.timestamp + chunk.duration) / 1000000) * 1000);
            turn.queue.push(btoa(String.fromCharCode(...data)), age);
          },
          error: () => failed(turn),
        });
        turn.encoder.configure(encoderFormat);
      }
      if (turn.context.sampleRate !== sampleRate) throw new Error('unexpected capture sample rate');
      turn.returnAudio.beforeSpeaker = playerAudioState(turn.player);
      const probe = lab.consume?.();
      turn.probe = probe && (pcma || encoderFormat === widebandFormat ? frameMs : probe);
      turn.requested = true;
      message('מתחבר לרמקול המצלמה…');
      const startReply = await command(turn, 'start');
      turn.returnAudio.start = startReply?.metrics;
      if (turn.cancel.signal.aborted) return;
      turn.node = new AudioWorkletNode(turn.context, 'homehub-talk-capture', {
        channelCount: 1, channelCountMode: 'explicit', numberOfInputs: 1, numberOfOutputs: 0,
        processorOptions: { samplesPerFrame },
      });
      turn.node.addEventListener('processorerror', () => failed(turn), { once: true });
      turn.node.port.onmessage = ({ data }) => {
        if (turn.cancel.signal.aborted) return;
        let frame;
        try {
          const { samples, sequence, startFrame } = data;
          // Return one credit even when the frame is too old to be useful.
          turn.node.port.postMessage({ ack: sequence });
          turn.captureDropped += Math.max(0, sequence - turn.nextSequence);
          turn.nextSequence = sequence + 1;
          const age = Math.max(0, (turn.context.currentTime - (startFrame + samplesPerFrame) / sampleRate) * 1000);
          turn.peakCaptureMs = Math.max(turn.peakCaptureMs, Math.round(age));
          if (age >= maximumQueuedMs) { turn.captureDropped++; return; }
          if (pcma) {
            turn.queue.push(btoa(String.fromCharCode(...encodeALaw(samples))), age);
            return;
          }
          if (turn.encoder.encodeQueueSize >= 4) { turn.encoderDropped++; return; }
          const timestamp = Math.round(startFrame * 1000000 / sampleRate);
          frame = new AudioData({ data: samples, format: 'f32', sampleRate, numberOfChannels: 1,
            numberOfFrames: samplesPerFrame, timestamp });
          turn.encoder.encode(frame);
        } catch { failed(turn); }
        finally { frame?.close(); }
      };
      turn.source = turn.context.createMediaStreamSource(capture);
      turn.source.connect(turn.node);
      turn.firstBatch = setTimeout(() => failed(turn), 1000);
      if (current === turn) message('השיחה פתוחה');
    } catch (error) {
      stop(error.name === 'NotAllowedError' ? 'דרושה הרשאת מיקרופון' : 'פתיחת השיחה נכשלה', turn);
    }
  }

  button.addEventListener('click', () => {
    if (current) stop();
    else if (stopping?.phase === 'retry') stopping.confirmed = confirmStop(stopping);
    else if (stopping?.phase === 'reconnect') reconnect();
    else if (!stopping && !button.disabled && allowed() && !prepare()) void start();
  }, { signal });
  button.addEventListener('keydown', event => {
    if (event.key === 'Enter' && event.repeat) event.preventDefault();
  }, { signal });
  return { stop, async stopAndConfirm() {
    stop();
    await stopping?.confirmed;
    return !stopping;
  }, playerClosed(player) {
    // A closed native transport is guarded server-side and by the worker
    // watchdog. Do not strand the entire tab on a removed/paused tile.
    if (!stopping || !player || stopping.player !== player) return;
    stopping.detached = true;
    if (stopping.phase === 'retry' || stopping.phase === 'reconnect') clearStop('חיבור הצפייה נסגר; סגירת הרמקול לא אומתה');
  }, playing(player) {
    // The server cannot open a new native player until the old worker releases its lease.
    if (stopping && player && player !== stopping.player) clearStop('חיבור המצלמה חודש. אפשר לפתוח דיבור מחדש.');
  }, metrics() {
    return current ? { ...current.queue.stats(), encoderDropped: current.encoderDropped, captureDropped: current.captureDropped, peakCaptureMs: current.peakCaptureMs, capture: current.captureSettings, returnAudio: { ...current.returnAudio, player: playerAudioState(current.player) } } : lastMetrics;
  } };
}
