export const supportsLiveTalk = () => Boolean(window.isSecureContext && navigator.mediaDevices?.getUserMedia &&
  window.AudioContext && window.AudioWorkletNode && window.AudioData && window.AudioEncoder);

const format = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 32000,
  opus: { format: 'opus', frameDuration: 20000, application: 'lowdelay' } };
const captureOptions = { audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false };

export function bindLiveTalk(camera, status) {
  const button = camera.buttons.talk;
  const address = '/api/devices/' + camera.id + '/talk';
  let current;
  let microphoneReady = false;
  let permissionPending = false;
  const message = text => {
    status.textContent = text;
    status.hidden = !text;
  };
  const command = (turn, action, packets) => fetch(address, {
    method: 'POST',
    keepalive: action === 'stop',
    signal: action === 'stop' ? AbortSignal.timeout(3200) : AbortSignal.any([turn.cancel.signal, AbortSignal.timeout(4500)]),
    headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'talk' },
    body: JSON.stringify({ view: turn.view, lease: turn.lease, action, packets }),
  }).then(async response => {
    await response.body?.cancel();
    if (!response.ok) throw new Error('speaker unavailable');
  });

  function stop(text = '', expected = current) {
    if (!expected || current !== expected) return;
    current = undefined;
    expected.cancel.abort();
    button.setAttribute('aria-pressed', 'false');
    if (expected.node) {
      expected.node.port.onmessage = null;
      expected.node.disconnect();
      expected.source?.disconnect();
    }
    expected.tracks?.forEach(track => track.stop());
    if (expected.encoder?.state !== undefined && expected.encoder.state !== 'closed') expected.encoder.close();
    void expected.context?.close().catch(() => {});
    expected.pending.length = 0;
    if (expected.requested) void command(expected, 'stop').catch(() => {
      if (!current && !button.disabled) message('לא התקבל אישור לסיום הדיבור');
    });
    window.removeEventListener('blur', loseFocus);
    window.removeEventListener('pagehide', loseFocus);
    document.removeEventListener('visibilitychange', hidden);
    clearTimeout(expected.limit);
    clearTimeout(expected.firstBatch);
    message(text);
  }
  const loseFocus = () => stop();
  const hidden = () => { if (document.hidden) stop(); };
  const failed = turn => stop('השיחה נותקה', turn);
  async function prepareMicrophone() {
    if (microphoneReady || permissionPending || button.disabled || !supportsLiveTalk()) return;
    permissionPending = true;
    message('ממתין להרשאת מיקרופון…');
    try {
      const capture = await navigator.mediaDevices.getUserMedia(captureOptions);
      capture.getTracks().forEach(track => track.stop());
      microphoneReady = true;
      button.setAttribute('aria-label', 'החזק כדי לדבר');
      message('החזק כדי לדבר');
    } catch {
      message('דרושה הרשאת מיקרופון');
    } finally {
      permissionPending = false;
    }
  }

  async function start() {
    if (current || !microphoneReady || button.disabled || !supportsLiveTalk()) return;
    const turn = { view: camera.owner, lease: crypto.randomUUID(), cancel: new AbortController(), pending: [], timestamp: 0 };
    current = turn;
    window.addEventListener('blur', loseFocus);
    window.addEventListener('pagehide', loseFocus);
    document.addEventListener('visibilitychange', hidden);
    button.setAttribute('aria-pressed', 'true');
    message('מכין דיבור…');
    try {
      // Resume under the original key/button activation, before prompting for the microphone.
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
      turn.limit = setTimeout(() => stop('', turn), 29000);
      message('משדר קול');
    } catch (error) {
      stop(error.name === 'NotAllowedError' ? 'דרושה הרשאת מיקרופון' : 'פתיחת השיחה נכשלה', turn);
    }
  }

  button.addEventListener('click', () => void prepareMicrophone());
  button.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || !microphoneReady) return;
    button.setPointerCapture(event.pointerId);
    void start();
  });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) {
    button.addEventListener(event, loseFocus);
  }
  button.addEventListener('keydown', event => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    if (!microphoneReady) return;
    event.preventDefault();
    if (!event.repeat) void start();
  });
  button.addEventListener('keyup', event => {
    if (event.key === ' ' || event.key === 'Enter') loseFocus();
  });
  return { stop };
}
