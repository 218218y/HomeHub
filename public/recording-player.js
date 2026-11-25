import { attachZoom } from './video-zoom.js';

export const cameraErrors = {
  cameraBusy: 'המצלמה מטפלת בבקשה נוספת. נסו שוב בעוד רגע.',
  cameraInUse: 'המצלמה פתוחה במקום נוסף. השהו אותה שם ונסו שוב.',
  archiveInUse: 'הקלטה אחרת מנוגנת כרגע. סגרו אותה ונסו שוב.',
  profileUnavailable: 'לא נמצאה הגדרת חיבור עבור המצלמה.',
  profileSignIn: 'החיבור לחשבון Xiaomi דורש אימות מחדש.',
  cameraUnavailable: 'החיבור למצלמה הסתיים. אפשר לנסות שוב.',
  unsupported: 'הפעולה אינה נתמכת במצלמה הזאת.',
  archiveUnavailable: 'כרטיס הזיכרון אינו זמין כרגע. בדקו שהוא מותקן ושההקלטה פעילה.',
  clipMissing: 'הקטע אינו זמין. רעננו את רשימת ההקלטות ונסו שוב.',
  clipIncomplete: 'המצלמה העבירה רק חלק מההקלטה. אפשר לנגן את החלק שהתקבל או לנסות שוב.',
  timedOut: 'המצלמה לא הגיבה בזמן. נסו שוב.',
};

export async function checked(response) {
  response = await response;
  if (response.ok) return response;
  const { error } = await response.json().catch(() => ({}));
  throw new Error(cameraErrors[error] || 'החיבור למציג אינו זמין. נסו שוב.');
}

async function* mediaChunks(body, framed) {
  let pending = new Uint8Array();
  let finished = false;
  for await (const chunk of body) {
    if (!framed) { yield chunk; continue; }
    let bytes = chunk;
    if (pending.length) {
      bytes = new Uint8Array(pending.length + chunk.length);
      bytes.set(pending);
      bytes.set(chunk, pending.length);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const parts = [];
    let length = 0;
    let cursor = 0;
    let failure;
    while (cursor + 5 <= bytes.length) {
      const kind = bytes[cursor];
      const size = view.getUint32(cursor + 1);
      if (size > 4 * 1024 * 1024 || finished) throw new Error(cameraErrors.clipIncomplete);
      if (cursor + 5 + size > bytes.length) break;
      cursor += 5;
      const payload = bytes.subarray(cursor, cursor + size);
      cursor += size;
      if (kind === 77) { parts.push(payload); length += size; }
      else if (kind === 88 && size === 0) finished = true;
      else if (kind === 69) { finished = true; failure = new TextDecoder().decode(payload); }
      else throw new Error(cameraErrors.clipIncomplete);
    }
    pending = bytes.slice(cursor);
    if (parts.length === 1) yield parts[0];
    else if (length) {
      const media = new Uint8Array(length);
      let offset = 0;
      for (const part of parts) { media.set(part, offset); offset += part.length; }
      yield media;
    }
    if (failure) throw new Error(cameraErrors[failure] ?? cameraErrors.clipIncomplete);
  }
  if (framed && (!finished || pending.length)) throw new Error(cameraErrors.clipIncomplete);
}

function until(target, event, signal) {
  return new Promise((resolve, reject) => {
    const listeners = new AbortController();
    const finish = error => {
      listeners.abort();
      if (error) reject(error);
      else resolve();
    };
    if (signal.aborted) return finish(signal.reason);
    target.addEventListener(event, () => finish(), { signal: listeners.signal });
    target.addEventListener('error', () => finish(new Error(cameraErrors.clipIncomplete)), { signal: listeners.signal });
    signal.addEventListener('abort', () => finish(signal.reason), { signal: listeners.signal });
  });
}

function elapsed(value) {
  const seconds = Math.floor(Math.max(0, value));
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

export function recordingPlayer({ screen, controls, status, download, onPosition = () => {} }) {
  const video = screen.querySelector('video');
  const placeholder = screen.querySelector('.archive-placeholder');
  const progress = controls.querySelector('input');
  const elapsedLabel = controls.querySelector('.recording-elapsed');
  const totalLabel = controls.querySelector('.recording-total');
  const playPause = controls.querySelector('.recording-play');
  const sound = controls.querySelector('.recording-audio');
  const zoom = attachZoom(screen, video, () => !video.hidden && video.videoWidth > 0);
  let request, clip, objectUrl, pendingSeek;
  let startOffset = 0;
  let autoplay = true;
  let readyToPlay = false;

  function currentOffset() { return pendingSeek ?? (video.currentTime + startOffset); }

  function update() {
    if (!clip) return;
    const offset = Math.min(currentOffset(), clip.duration);
    if (document.activeElement !== progress || pendingSeek === undefined) progress.value = offset;
    elapsedLabel.textContent = elapsed(offset);
    progress.setAttribute('aria-valuetext', elapsed(offset) + ' מתוך ' + elapsed(clip.duration));
    const end = video.buffered.length ? video.buffered.end(video.buffered.length - 1) + startOffset : 0;
    progress.style.setProperty('--received', Math.min(100, 100 * end / clip.duration) + '%');
    progress.style.setProperty('--played', 100 * offset / clip.duration + '%');
    const label = video.paused || video.ended ? 'נגן' : 'השהה';
    playPause.setAttribute('aria-label', label);
    playPause.querySelector('use').setAttribute('href', '/assets/icons.svg#' + (label === 'נגן' ? 'play' : 'pause'));
    if (readyToPlay && pendingSeek === undefined) onPosition(clip.start + offset);
  }

  function applySeek() {
    if (pendingSeek === undefined || video.readyState < HTMLMediaElement.HAVE_METADATA) return;
    const wanted = Math.max(0, pendingSeek - startOffset);
    for (let i = 0; i < video.buffered.length; i++) {
      const start = video.buffered.start(i);
      const end = video.buffered.end(i);
      if (wanted < start - 0.3 || wanted > end - 0.025) continue;
      pendingSeek = undefined;
      readyToPlay = true;
      video.currentTime = Math.max(start, wanted);
      status.textContent = '';
      if (autoplay) void video.play().catch(() => {});
      return;
    }
  }

  function reset() {
    request?.abort();
    request = clip = pendingSeek = undefined;
    readyToPlay = false;
    video.pause();
    video.hidden = true;
    if (video.hasAttribute('src') || video.srcObject) {
      video.srcObject = null;
      video.removeAttribute('src');
      video.load();
    }
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = undefined;
    zoom.reset();
    placeholder.hidden = false;
    controls.hidden = download.hidden = true;
    download.removeAttribute('href');
    status.textContent = '';
  }

  async function play(next, path, offset = 0) {
    reset();
    const controller = request = new AbortController();
    clip = next;
    pendingSeek = Math.min(Math.max(0, offset), next.duration - 0.15);
    startOffset = 0;
    autoplay = true;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout((Math.max(next.duration + 25, 85) + 6) * 1000)]);
    const url = new URL(path, location.href);
    url.searchParams.set('stream', '1');
    status.textContent = 'טוען הקלטה מהכרטיס…';
    controls.hidden = false;
    progress.max = next.duration;
    totalLabel.textContent = elapsed(next.duration);
    update();
    let source;
    let length = 0;
    try {
      const response = await checked(fetch(url, { signal }));
      startOffset = Number(response.headers.get('X-Camera-Start-Offset') || 0) / 1000;
      const framed = Boolean(response.headers.get('X-Camera-Video-Type'));
      const type = response.headers.get('X-Camera-Video-Type') || response.headers.get('Content-Type');
      const Source = window.MediaSource || window.ManagedMediaSource;
      if (type === 'video/mp4') {
        const chunks = [];
        for await (const chunk of mediaChunks(response.body, framed)) chunks.push(chunk);
        signal.throwIfAborted();
        const file = new Blob(chunks, { type });
        if (!file.size) throw new Error(cameraErrors.clipIncomplete);
        length = file.size;
        objectUrl = URL.createObjectURL(file);
        video.src = objectUrl;
        video.hidden = false;
        placeholder.hidden = true;
        applySeek();
      } else {
        if (!type || !Source?.isTypeSupported(type)) throw new Error('הדפדפן אינו תומך בפורמט ההקלטה.');
        source = new Source();
        const opened = until(source, 'sourceopen', signal);
        video.disableRemotePlayback = true;
        if (Source === window.ManagedMediaSource) video.srcObject = source;
        else { objectUrl = URL.createObjectURL(source); video.src = objectUrl; }
        video.hidden = false;
        placeholder.hidden = true;
        await opened;
        const buffer = source.addSourceBuffer(type);
        source.duration = Math.max(0.1, next.duration - startOffset);
        for await (const chunk of mediaChunks(response.body, framed)) {
          signal.throwIfAborted();
          const appended = until(buffer, 'updateend', signal);
          buffer.appendBuffer(chunk);
          await appended;
          length += chunk.length;
          applySeek();
          update();
        }
        if (source.readyState === 'open') source.endOfStream();
        if (pendingSeek !== undefined) status.textContent = 'נקודת הזמן שבחרת נמצאת מעבר לחלק שהתקבל.';
      }
      if (length && length <= 16 * 1024 * 1024) {
        url.search = '?download=1';
        download.href = url;
        download.hidden = false;
      }
    } catch (error) {
      if (request !== controller) return;
      if (source?.readyState === 'open') {
        try { source.endOfStream(); } catch { /* An append may be ending. */ }
      }
      controller.abort();
      status.textContent = error.name === 'TimeoutError' ? cameraErrors.timedOut
        : error instanceof TypeError ? cameraErrors.clipIncomplete : error.message;
    }
  }

  progress.addEventListener('input', () => {
    if (!clip) return;
    if (pendingSeek === undefined) autoplay = !video.paused;
    pendingSeek = Math.min(Number(progress.value), clip.duration - 0.12);
    video.pause();
    status.textContent = 'טוען את נקודת הזמן…';
    applySeek();
    update();
  });
  playPause.addEventListener('click', () => {
    if (pendingSeek !== undefined) { autoplay = !autoplay; return; }
    if (video.paused) { autoplay = true; void video.play().catch(() => {}); }
    else { autoplay = false; video.pause(); }
  });
  sound.addEventListener('click', () => {
    video.muted = !video.muted;
    sound.setAttribute('aria-label', video.muted ? 'הפעל שמע' : 'השתק');
    sound.querySelector('use').setAttribute('href', '/assets/icons.svg#' + (video.muted ? 'mute' : 'volume'));
  });
  for (const event of ['timeupdate', 'play', 'pause', 'ended']) video.addEventListener(event, update);
  for (const event of ['loadeddata', 'progress', 'canplay']) video.addEventListener(event, () => { applySeek(); update(); });
  return { play, reset, get instant() { return clip ? clip.start + currentOffset() : undefined; } };
}
