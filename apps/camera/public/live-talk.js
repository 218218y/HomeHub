export const supportsLiveTalk = () => Boolean(window.isSecureContext && navigator.mediaDevices?.getUserMedia &&
  window.AudioContext && window.AudioWorkletNode && window.AudioData && window.AudioEncoder);

const format = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 32000,
  opus: { format: 'opus', frameDuration: 20000, application: 'lowdelay' } };
const captureOptions = { audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false };

export function bindLiveTalk(camera, status, listen) {
  const button = camera.buttons.talk;
  const address = '/api/devices/' + camera.id + '/talk';
  let current;
  let closing = false;
  let generation = 0;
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
    await response.body?.cancel();
    if (!response.ok) throw new Error('speaker unavailable');
  });

  function stop(text = '', expected = current) {
    if (!expected || current !== expected) return;
    current = undefined;
    expected.cancel.abort();
    button.setAttribute('aria-pressed', 'false');
    button.setAttribute('aria-label', 'פתח דיבור דו־צדדי');
    if (expected.node) {
      expected.node.port.onmessage = null;
      expected.node.disconnect();
      expected.source?.disconnect();
    }
    expected.tracks?.forEach(track => track.stop());
    if (expected.encoder?.state !== undefined && expected.encoder.state !== 'closed') expected.encoder.close();
    void expected.context?.close().catch(() => {});
    expected.pending.length = 0;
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
    closing = true;
    button.setAttribute('aria-busy', 'true');
    message(text || 'סוגר את הדיבור…');
    void command(expected, 'stop').then(() => message(text), () => {
      message('המיקרופון נסגר. לא התקבל אישור לעצירת רמקול המצלמה');
    }).finally(() => {
      closing = false;
      button.removeAttribute('aria-busy');
    });
  }
  const loseFocus = () => stop();
  const hidden = () => { if (document.hidden) stop(); };
  const failed = turn => stop('השיחה נותקה', turn);

  async function start() {
    if (current || closing || button.disabled || document.hidden || !supportsLiveTalk()) return;
    const turn = { view: camera.owner, lease: crypto.randomUUID(), generation: ++generation,
      cancel: new AbortController(), pending: [], timestamp: 0 };
    current = turn;
    window.addEventListener('pagehide', loseFocus);
    window.addEventListener('offline', loseFocus);
    document.addEventListener('visibilitychange', hidden);
    button.setAttribute('aria-pressed', 'true');
    button.setAttribute('aria-label', 'סגור דיבור דו־צדדי');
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
      turn.encoder = new AudioEncoder({
        output(chunk) {
          if (turn.cancel.signal.aborted) return;
          const data = new Uint8Array(chunk.byteLength);
          if (data.length > 640 || chunk.duration !== 20000) {
            failed(turn);
            return;
          }
          chunk.copyTo(data);
          turn.pending.push(btoa(String.fromCharCode(...data)));
          if (turn.pending.length === 4) {
            const packets = turn.pending.splice(0);
            if (!turn.sending) {
              turn.sending = true;
              clearTimeout(turn.firstBatch);
              void command(turn, 'frames', packets).catch(() => failed(turn)).finally(() => { turn.sending = false; });
            }
          }
        },
        error: () => failed(turn),
      });
      turn.encoder.configure(format);
      turn.requested = true;
      message('מתחבר לרמקול המצלמה…');
      await command(turn, 'start');
      if (turn.cancel.signal.aborted) return;
      turn.node = new AudioWorkletNode(turn.context, 'homehub-talk-capture', {
        channelCount: 1, channelCountMode: 'explicit', numberOfInputs: 1, numberOfOutputs: 0,
      });
      turn.node.port.onmessage = ({ data }) => {
        if (turn.cancel.signal.aborted || turn.encoder.encodeQueueSize >= 4) return;
        const frame = new AudioData({ data, format: 'f32', sampleRate: 48000, numberOfChannels: 1,
          numberOfFrames: 960, timestamp: turn.timestamp });
        try { turn.encoder.encode(frame); }
        catch { failed(turn); }
        finally { frame.close(); }
        turn.timestamp += 20000;
      };
      turn.source = turn.context.createMediaStreamSource(capture);
      turn.source.connect(turn.node);
      turn.firstBatch = setTimeout(() => failed(turn), 1000);
      turn.listening = true;
      listen(true);
      if (current === turn) message('דיבור דו־צדדי פתוח');
    } catch (error) {
      stop(error.name === 'NotAllowedError' ? 'דרושה הרשאת מיקרופון' : 'פתיחת השיחה נכשלה', turn);
    }
  }

  button.addEventListener('click', () => {
    if (current) stop();
    else void start();
  });
  button.addEventListener('keydown', event => {
    if (event.key === 'Enter' && event.repeat) event.preventDefault();
  });
  return { stop };
}
