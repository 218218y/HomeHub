import { filterTalkReturn } from './talk-return.js';

export const supportsLiveTalk = () => Boolean(window.isSecureContext && navigator.mediaDevices?.getUserMedia &&
  window.AudioContext && window.AudioWorkletNode && window.AudioData && window.AudioEncoder);

const format = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 32000,
  opus: { format: 'opus', frameDuration: 20000, application: 'lowdelay' } };
const captureOptions = { audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false };

const batchMinimum = 4;
const queueLimit = 12;
const maximumQueuedMs = queueLimit * 20;

export function speechQueue(send, fail, now = () => performance.now()) {
  const pending = [];
  const stats = { submitted: 0, acknowledged: 0, browserDropped: 0, workerDropped: 0, peakQueueMs: 0 };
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
      if (Number.isInteger(result?.dropped) && result.dropped >= 0) stats.workerDropped += result.dropped;
      worker = result?.metrics ?? worker;
      sending = false;
      flush();
    }, () => { if (!closed) fail(); });
  }

  return {
    push(encoded) {
      if (closed) return;
      const at = now();
      pending.push({ encoded, at });
      prune(at);
      flush();
    },
    close() { closed = true; pending.length = 0; },
    stats: () => ({ ...stats, worker }),
  };
}

export function bindLiveTalk(camera, status, listen, reconnect, allowed = () => true, muteEcho = () => {}) {
  const button = camera.buttons.talk;
  const address = '/api/devices/' + camera.id + '/talk';
  let current;
  let stopping;
  let generation = 0;
  let lastMetrics;
  const message = text => {
    status.textContent = text;
    status.hidden = !text;
  };
  const command = (turn, action, packets) => fetch(address, {
    method: 'POST',
    keepalive: action === 'stop',
    signal: action === 'stop' ? AbortSignal.timeout(3200) : AbortSignal.any([turn.cancel.signal, AbortSignal.timeout(4500)]),
    headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'talk' },
    body: JSON.stringify({ view: turn.view, lease: turn.lease, generation: turn.generation, action, packets }),
  }).then(async response => {
    if (action !== 'start' && response.ok) return response.json().catch(() => undefined);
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
    message('ממתין לאישור שהרמקול נסגר…');
    try {
      const reply = await command(turn, 'stop');
      if (stopping === turn) {
        if (reply?.metrics && lastMetrics) lastMetrics.worker = reply.metrics;
        clearStop(turn.message);
      }
    } catch (error) {
      if (stopping !== turn) return;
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
    if (expected.node) {
      expected.node.port.onmessage = null;
      expected.node.disconnect();
      expected.source?.disconnect();
    }
    expected.tracks?.forEach(track => track.stop());
    if (expected.encoder?.state !== undefined && expected.encoder.state !== 'closed') expected.encoder.close();
    void expected.context?.close().catch(() => {});
    expected.queue.close();
    expected.echoFilter?.close();
    lastMetrics = { ...expected.queue.stats(), encoderDropped: expected.encoderDropped };
    window.removeEventListener('blur', loseFocus);
    window.removeEventListener('pagehide', loseFocus);
    window.removeEventListener('offline', loseFocus);
    document.removeEventListener('visibilitychange', hidden);
    clearTimeout(expected.firstBatch);
    if (expected.listening) listen(false);
    if (!expected.requested) {
      message(text);
      return;
    }
    const { lease, generation, view, player } = expected;
    stopping = { lease, generation, view, player, attempts: 0, message: text };
    stopping.confirmed = confirmStop(stopping);
  }
  const loseFocus = () => stop();
  const hidden = () => { if (document.hidden) stop(); };
  const failed = turn => stop('השיחה נותקה', turn);

  async function start() {
    if (current || stopping || !allowed() || button.disabled || document.hidden || !supportsLiveTalk()) return;
    const turn = { view: camera.owner, player: camera.player, lease: crypto.randomUUID(), generation: ++generation,
      cancel: new AbortController(), timestamp: 0, encoderDropped: 0 };
    turn.queue = speechQueue(packets => {
      clearTimeout(turn.firstBatch);
      return command(turn, 'frames', packets);
    }, () => failed(turn));
    current = turn;
    window.addEventListener('pagehide', loseFocus);
    window.addEventListener('offline', loseFocus);
    document.addEventListener('visibilitychange', hidden);
    button.setAttribute('aria-pressed', 'true');
    showAction('סגור דיבור דו־צדדי');
    message('פותח מיקרופון…');
    try {
      // Resume during the button activation so it still works after a permission prompt.
      turn.context = new AudioContext({ sampleRate: format.sampleRate });
      const resume = turn.context.resume();
      void resume.catch(() => {});
      const supported = await AudioEncoder.isConfigSupported(format);
      if (!supported.supported) throw new Error('unsupported audio');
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
      turn.tracks.forEach(track => track.addEventListener('ended', () => failed(turn), { once: true }));
      await resume;
      await turn.context.audioWorklet.addModule('/assets/talk-capture.js');
      if (turn.cancel.signal.aborted) return;
      if (camera.features?.talkEchoFilter && turn.player?.video) {
        const filterFailed = () => {
          turn.echoUnavailable = true;
          if (current === turn && turn.listening) message('השיחה פתוחה. סינון ההד אינו זמין.');
        };
        try { turn.echoFilter = filterTalkReturn(turn.player, muteEcho, filterFailed); }
        catch { filterFailed(); }
      }
      turn.encoder = new AudioEncoder({
        output(chunk) {
          if (turn.cancel.signal.aborted) return;
          const data = new Uint8Array(chunk.byteLength);
          if (data.length > 640 || chunk.duration !== 20000) {
            failed(turn);
            return;
          }
          chunk.copyTo(data);
          turn.queue.push(btoa(String.fromCharCode(...data)));
        },
        error: () => failed(turn),
      });
      turn.encoder.configure(format);
      await turn.echoFilter?.initialized;
      if (turn.cancel.signal.aborted) return;
      turn.requested = true;
      message('מתחבר לרמקול המצלמה…');
      await command(turn, 'start');
      if (turn.cancel.signal.aborted) return;
      turn.node = new AudioWorkletNode(turn.context, 'homehub-talk-capture', {
        channelCount: 1, channelCountMode: 'explicit', numberOfInputs: 1, numberOfOutputs: 0,
      });
      turn.node.port.onmessage = ({ data }) => {
        if (turn.cancel.signal.aborted) return;
        const timestamp = turn.timestamp;
        turn.timestamp += 20000;
        if (turn.encoder.encodeQueueSize >= 4) { turn.encoderDropped++; return; }
        const frame = new AudioData({ data, format: 'f32', sampleRate: 48000, numberOfChannels: 1,
          numberOfFrames: 960, timestamp });
        try { turn.encoder.encode(frame); }
        catch { failed(turn); }
        finally { frame.close(); }
        turn.echoFilter?.reference(data);
      };
      turn.source = turn.context.createMediaStreamSource(capture);
      turn.source.connect(turn.node);
      turn.firstBatch = setTimeout(() => failed(turn), 1000);
      turn.listening = true;
      listen(true);
      if (current === turn) message(turn.echoUnavailable ? 'השיחה פתוחה. סינון ההד אינו זמין.'
        : turn.echoFilter ? 'השיחה פתוחה · האזנה בהפסקות הדיבור' : 'דיבור דו־צדדי פתוח');
    } catch (error) {
      stop(error.name === 'NotAllowedError' ? 'דרושה הרשאת מיקרופון' : 'פתיחת השיחה נכשלה', turn);
    }
  }

  button.addEventListener('click', () => {
    if (current) stop();
    else if (stopping?.phase === 'retry') stopping.confirmed = confirmStop(stopping);
    else if (stopping?.phase === 'reconnect') reconnect();
    else void start();
  });
  button.addEventListener('keydown', event => {
    if (event.key === 'Enter' && event.repeat) event.preventDefault();
  });
  return { stop, async stopAndConfirm() {
    stop();
    await stopping?.confirmed;
    return !stopping;
  }, playing(player) {
    // The server cannot open a new native player until the old worker releases its lease.
    if (stopping && player && player !== stopping.player) clearStop('חיבור המצלמה חודש. אפשר לפתוח דיבור מחדש.');
  }, metrics() {
    return current ? { ...current.queue.stats(), encoderDropped: current.encoderDropped } : lastMetrics;
  } };
}
