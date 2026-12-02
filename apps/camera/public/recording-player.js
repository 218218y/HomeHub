import { attachZoom } from './video-zoom.js';
import { mount } from './runtime.js';

export const cameraErrors = {
  cameraBusy: 'המצלמה מטפלת בבקשה נוספת. נסו שוב בעוד רגע.',
  cameraInUse: 'המצלמה פתוחה במקום נוסף. השהו אותה שם ונסו שוב.',
  archiveInUse: 'הקלטה אחרת מנוגנת כרגע. סגרו אותה ונסו שוב.',
  profileUnavailable: 'לא נמצאה הגדרת חיבור עבור המצלמה.',
  profileSignIn: 'החיבור לחשבון Xiaomi דורש אימות מחדש.',
  addressSettingsInvalid: 'קובץ כתובות המצלמות פגום ונשמר לעיון. יש לשחזר עותק תקין לפני שינוי כתובת.',
  addressSettingsUnreadable: 'אין אפשרות לקרוא את קובץ כתובות המצלמות. בדקו הרשאות וגישה לקובץ.',
  addressRecoveryPending: 'עדכון הכתובת טרם הושלם. המערכת מנסה לשחזר את כתובות הערוצים.',
  cameraUnavailable: 'החיבור למצלמה הסתיים. אפשר לנסות שוב.',
  transport: 'המצלמה לא השיבה לפתיחת החיבור.',
  deviceAuthentication: 'המצלמה דחתה את אימות החיבור.',
  sessionExpired: 'החיבור להקלטות הסתיים. אפשר לנסות שוב.',
  unsupported: 'הפעולה אינה נתמכת במצלמה הזאת.',
  archiveUnavailable: 'כרטיס הזיכרון אינו זמין כרגע. בדקו שהוא מותקן ושההקלטה פעילה.',
  archiveCatalogInvalid: 'המצלמה החזירה רשימת הקלטות פגומה. נסו לרענן.',
  clipMissing: 'הקטע אינו זמין. רעננו את רשימת ההקלטות ונסו שוב.',
  clipIncomplete: 'המצלמה העבירה רק חלק מההקלטה. אפשר לנגן את החלק שהתקבל או לנסות שוב.',
  clipTooLarge: 'הקובץ חורג ממגבלת 16 MiB של קריאת הקובץ הישירה מהמצלמה.',
  archiveUnverified: 'לא ניתן לאמת שהקטע הגיע במלואו עם רצועות המדיה שלו. הקובץ לא נשמר.',
  archiveCapacity: 'אין כרגע מקום פנוי להכנת הורדה. נסו שוב לאחר סיום הורדות אחרות.',
  timedOut: 'המצלמה לא הגיבה בזמן. נסו שוב.',
};

export function catalogNotice(data) {
  if (data.catalogStatus === 'stale') return 'הרענון נכשל. מוצגת רשימת ההקלטות השמורה. אפשר לנסות שוב.';
  if (data.catalogStatus === 'partial') return 'המצלמה החזירה רשימת הקלטות חלקית. אפשר לנסות לרענן.';
  return '';
}

export async function checked(response) {
  response = await response;
  if (response.ok) return response;
  const { error } = await response.json().catch(() => ({}));
  throw Object.assign(new Error(cameraErrors[error] || 'החיבור למציג אינו זמין. נסו שוב.'), { code: error });
}

export function recordingConnection(claim = () => {}) {
  const owner = crypto.randomUUID();
  let connection;
  function close() {
    const previous = connection;
    connection = undefined;
    previous?.controller.abort();
    if (previous) claim(undefined);
  }
  return {
    close,
    open(id, group, replace = false) {
      if (connection?.id === id) {
        if (!replace) return connection.ready;
        connection.controller.abort();
      } else close();
      const controller = new AbortController();
      const current = connection = { id, controller };
      claim(group);
      const path = mount + '/api/devices/' + id + '/session?view=' + owner + '&mode=archive';
      const released = () => { if (connection === current) close(); };
      return current.ready = checked(fetch(path, { signal: controller.signal })).then(response => {
        void response.text().catch(() => {}).finally(released);
        return owner;
      }, error => {
        released();
        throw error;
      });
    },
  };
}

async function* mediaChunks(body, framed, completion, separateInit = false) {
  let pending = new Uint8Array();
  let finished = false;
  for await (const chunk of body) {
    completion.bytes = (completion.bytes ?? 0) + chunk.length;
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
      if (kind === 77 && separateInit) {
        separateInit = false;
        if (size) yield payload;
      }
      else if (kind === 77) { parts.push(payload); length += size; }
      else if (kind === 68 && size === 0) completion.downloadable = true;
      else if (kind === 65 && size <= 1024 && completion.report === undefined) {
        const report = JSON.parse(new TextDecoder().decode(payload));
        if (!report || typeof report !== 'object' || Array.isArray(report)) throw new Error(cameraErrors.clipIncomplete);
        completion.report = report;
      }
      else if (kind === 88) {
        const next = size ? new TextDecoder().decode(payload) : '';
        if (size && (!/^[1-9]\d{0,9}$/.test(next) || Number(next) > 0xffffffff)) throw new Error(cameraErrors.clipIncomplete);
        finished = true;
        completion.terminal = 'complete';
        completion.next = next ? Number(next) : undefined;
      }
      else if (kind === 69 && size > 0 && size <= 64) {
        finished = true;
        completion.terminal = 'producer-error';
        failure = new TextDecoder().decode(payload);
      }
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
    if (failure) throw Object.assign(new Error(cameraErrors[failure] ?? cameraErrors.clipIncomplete), { code: failure });
  }
  if (framed && (!finished || pending.length)) throw new Error(cameraErrors.clipIncomplete);
}

function until(target, event, signal, action) {
  return new Promise((resolve, reject) => {
    const listeners = new AbortController();
    const finish = error => {
      listeners.abort();
      if (error) reject(error);
      else resolve();
    };
    if (signal.aborted) return finish(signal.reason);
    target.addEventListener(event, () => finish(), { signal: listeners.signal });
    const mediaFailure = () => finish(new Error(cameraErrors.clipIncomplete));
    for (const failure of ['error', 'abort']) target.addEventListener(failure, mediaFailure, { signal: listeners.signal });
    signal.addEventListener('abort', () => finish(signal.reason), { signal: listeners.signal });
    try { action?.(); }
    catch (error) { finish(error); }
  });
}

const boundaryTolerance = 0.075; // Only absorb sample-level rounding.
const bufferedGapLookahead = 0.25; // The decoder can stall before the end of the current range.
const archiveLookahead = 20; // Playback seconds before requesting the next window.
const archiveBackBuffer = 45; // Source seconds retained for short backward seeks.
const provisionalLimit = 16 * 1024 * 1024; // Match the Camera Device whole-file budget.

function verifiedWindow(end, completion, batch, offset) {
  const report = completion.report;
  if (!report) return 'missing-report';
  if (report.start !== batch.start || report.speed !== 1 || !Number.isSafeInteger(report.maxGapMs) ||
      report.maxGapMs < 0 || !Number.isSafeInteger(report.lastMs) || !Number.isSafeInteger(report.firstMs) ||
      report.firstMs < 0 || report.lastMs < report.firstMs) return 'invalid-report';
  if (completion.terminal !== 'complete' || (completion.next !== undefined && completion.next !== end) ||
      report.reason !== (completion.next === undefined ? 'finished' : 'continuation')) return 'terminal-mismatch';
  if (report.firstMs !== Math.round(offset * 1000)) return 'first-pts-mismatch';
  if (report.maxGapMs > 300) return 'source-gap';
  const timing = report.timing;
  if (timing?.version !== 1) return 'missing-fragment-timing';
  if (timing.compressedMs || timing.segmentShiftMs) return 'clock-adjusted';
  if (timing.indexedMs !== batch.duration * 1000 ||
      timing.ackMs !== null && timing.ackMs !== timing.indexedMs) return 'duration-mismatch';

  const readTrack = track => {
    if (!track || !['firstTick', 'endTick', 'lastDuration', 'largestGap', 'timescale'].every(field =>
      Number.isSafeInteger(track[field]) && track[field] >= 0) ||
      track.timescale === 0 || track.lastDuration === 0 || track.endTick - track.firstTick < track.lastDuration) return;
    const ms = tick => tick * 1000 / track.timescale;
    return { first: ms(track.firstTick), last: ms(track.endTick - track.lastDuration),
      end: ms(track.endTick), gap: ms(track.largestGap), duration: ms(track.lastDuration) };
  };
  const track = readTrack(timing.video);
  if (!track || track.first !== 0 || track.duration > 300 || track.gap > boundaryTolerance * 1000) return 'missing-fragment-timing';
  const mediaEnd = report.firstMs + track.end;
  if (Math.abs(mediaEnd - (end - batch.start) * 1000) > boundaryTolerance * 1000) return 'fragment-end-boundary';
  if (Math.abs(report.firstMs + track.last - report.lastMs) > boundaryTolerance * 1000) return 'last-pts-boundary';
  if (report.audioSeen || timing.audio) {
    const audio = readTrack(timing.audio);
    if (!audio || audio.first > boundaryTolerance * 1000 || audio.gap > boundaryTolerance * 1000 ||
        Math.abs(audio.end - track.end) > boundaryTolerance * 1000) return 'audio-coverage';
  }
  if (timing.source?.videoGaps) return 'source-gap';
  if (timing.source?.lateVideo || timing.source?.audioDrops) return 'source-timing-unverified';
  return 'validated';
}

function nextWindow(header, end, completion, batch, offset) {
  if (!header) return { reason: 'no-offer' };
  const match = /^([12]):(\d{1,10}):(\d{1,3})$/.exec(header);
  if (!match || Number(match[2]) !== end || end <= batch.start || end > 0xffffffff ||
      Number(match[3]) < 1 || Number(match[3]) > 900) return { reason: 'invalid-offer' };
  const reason = verifiedWindow(end, completion, batch, offset);
  const progressive = completion.report?.timing?.source?.absolute === true;
  return { reason, next: reason === 'validated' ? { start: end, duration: Number(match[3]), progressive } : undefined };
}

function identicalInit(previous, incoming) {
  return previous?.length === incoming.length && previous.every((value, index) => value === incoming[index]);
}

function elapsed(value) {
  const seconds = Math.floor(Math.max(0, value));
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

export function recordingPlayer({ screen, controls, status, download, downloadStatus, onSeek, onPosition = () => {}, onEnded = () => false }) {
  const video = screen.querySelector('video');
  const placeholder = screen.querySelector('.archive-placeholder');
  const progress = controls.querySelector('input');
  const elapsedLabel = controls.querySelector('.recording-elapsed');
  const totalLabel = controls.querySelector('.recording-total');
  const playPause = controls.querySelector('.recording-play');
  const sound = controls.querySelector('.recording-audio');
  const speed = document.createElement('select');
  speed.className = 'recording-speed';
  speed.setAttribute('aria-label', 'מהירות צפייה');
  speed.title = 'מהירות צפייה';
  speed.dir = 'ltr';
  speed.replaceChildren(...[0.5, 1, 4, 16].map(rate => new Option(rate + '×', rate)));
  speed.value = '1';
  sound.before(speed);
  const volume = document.createElement('input');
  volume.type = 'range';
  volume.className = 'recording-volume';
  volume.min = '0';
  volume.max = '100';
  volume.value = String(Math.round(video.volume * 100));
  volume.hidden = true;
  volume.setAttribute('aria-label', 'עוצמת השמע בהקלטה');
  sound.after(volume);
  volume.addEventListener('input', () => { video.volume = Number(volume.value) / 100; });
  const zoom = attachZoom(screen, video, () => !video.hidden && video.videoWidth > 0);
  let request, clip, objectUrl, pendingSeek, previewOffset, completed, retryAt;
  let downloadRequest, downloadClip;
  const downloadLabel = download.querySelector('span');
  function setDownloadLabel(label) {
    downloadLabel.textContent = label;
    download.setAttribute('aria-label', label);
    download.title = label;
  }
  const recordingStamp = new Intl.DateTimeFormat('he-IL', {
    timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'medium',
  });
  const megabytes = new Intl.NumberFormat('he-IL', { maximumFractionDigits: 1 });
  let startOffset = 0, firstClipEnd = 0;
  let mediaSpeed = 1, requestedSpeed = 1;
  let receivedStart, receivedAt, streamFinished;
  let soundOn = !video.muted;
  let wantsPlay = true;
  let readyToPlay = false;
  let waitingTimer, sourceGap, absoluteMediaClock, decoderRecovery;
  const gapMessage = 'יש פער בהקלטה. אפשר להמשיך מהתמונה הזמינה הבאה.';
  const waitingMessage = 'ממתין להמשך ההקלטה…';
  const scanMessage = 'מכין רצף לצפייה מהירה…';
  const slowScanMessage = 'הקריאה איטית מהקצב שנבחר. הצפייה תימשך כשהמאגר יספיק.';
  const downloading = new DOMException('Download requested', 'AbortError');
  const initialPrompt = placeholder.querySelector('p').textContent;

  function currentOffset() { return pendingSeek ?? (video.currentTime * mediaSpeed + startOffset); }

  function syncSound() {
    sound.disabled = Number(speed.value) > 1;
    video.muted = sound.disabled || !soundOn;
    volume.hidden = video.muted;
    sound.title = sound.disabled ? 'צפייה מהירה ללא שמע' : '';
    sound.setAttribute('aria-label', sound.title || (video.muted ? 'הפעל שמע' : 'השתק'));
    sound.querySelector('use').setAttribute('href', '/assets/icons.svg#' + (video.muted ? 'mute' : 'volume'));
  }

  function setPlaybackRate() {
    try {
      video.playbackRate = Number(speed.value) / mediaSpeed;
      video.defaultPlaybackRate = video.playbackRate;
    } catch {
      status.textContent = 'הדפדפן אינו תומך במהירות שנבחרה.';
    }
  }

  speed.addEventListener('change', () => {
    const rate = Number(speed.value);
    syncSound();
    const readSpeed = Math.max(1, rate);
    const needsNewMedia = readSpeed < mediaSpeed || (readSpeed !== requestedSpeed && !streamFinished);
    if (clip && request && !request.signal.aborted && needsNewMedia) {
      const instant = clip.start + currentOffset();
      prepareSeek();
      onSeek(instant);
      return;
    }
    setPlaybackRate();
    playVideo();
  });

  function renderIntent() {
    const action = decoderRecovery !== undefined ? 'דלג לטווח הבא' : sourceGap !== undefined ? 'המשך אחרי הפער' : undefined;
    const label = action ?? (wantsPlay ? 'השהה' : 'נגן');
    if (playPause.getAttribute('aria-label') === label) return;
    playPause.setAttribute('aria-label', label);
    playPause.querySelector('use').setAttribute('href', '/assets/icons.svg#' + (wantsPlay && !action ? 'pause' : 'play'));
  }

  function update() {
    if (!clip) return;
    const offset = Math.min(previewOffset ?? currentOffset(), clip.duration);
    progress.value = offset;
    elapsedLabel.textContent = elapsed(offset);
    progress.setAttribute('aria-valuetext', elapsed(offset) + ' מתוך ' + elapsed(clip.duration));
    const end = video.buffered.length ? video.buffered.end(video.buffered.length - 1) * mediaSpeed + startOffset : 0;
    progress.style.setProperty('--received', Math.min(100, 100 * end / clip.duration) + '%');
    progress.style.setProperty('--played', 100 * offset / clip.duration + '%');
    if (readyToPlay && pendingSeek === undefined && previewOffset === undefined) onPosition(clip.start + offset);
  }

  function showFrame() {
    if (!readyToPlay || video.seeking || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    video.hidden = false;
    placeholder.hidden = true;
  }

  function playVideo() {
    if (!wantsPlay || !readyToPlay || !video.paused || sourceGap !== undefined || decoderRecovery !== undefined) return;
    if (Number(speed.value) > 1 && !streamFinished) {
      const at = video.currentTime;
      const end = Array.from({ length: video.buffered.length }, (_, i) => i)
        .findLast(i => video.buffered.start(i) <= at + 0.015 && video.buffered.end(i) > at);
      if (end === undefined) return;
      const last = video.buffered.end(end);
      const seconds = (performance.now() - receivedAt) / 1000;
      const feedRate = (last - receivedStart) / seconds;
      const rate = video.playbackRate;
      const remaining = Math.max(0, (clip.duration - startOffset) / mediaSpeed - at);
      // Reserve enough buffered time for a card that sends frames more
      // slowly than the selected scan rate. The margin absorbs frame bursts.
      const lead = Math.min(remaining, Math.max(2 * rate, remaining * (1 - 0.9 * feedRate / rate) + rate));
      const observedBoundary = last * mediaSpeed + startOffset >= firstClipEnd;
      if (seconds < 2 || !observedBoundary || last - at < lead) {
        if (!status.textContent || status.textContent === waitingMessage ||
            status.textContent === scanMessage || status.textContent === slowScanMessage) {
          status.textContent = seconds >= 2 && feedRate < rate ? slowScanMessage : scanMessage;
        }
        return;
      }
    }
    if (status.textContent === scanMessage || status.textContent === slowScanMessage) status.textContent = '';
    const current = request;
    void video.play().catch(error => {
      if (request === current && error.name === 'NotAllowedError' && wantsPlay && readyToPlay) {
        wantsPlay = false;
        renderIntent();
      }
    });
  }

  function applySeek() {
    if (pendingSeek === undefined || video.readyState < HTMLMediaElement.HAVE_METADATA) return;
    const wanted = Math.max(0, (pendingSeek - startOffset) / mediaSpeed);
    for (let i = 0; i < video.buffered.length; i++) {
      const start = video.buffered.start(i);
      const end = video.buffered.end(i);
      const lead = streamFinished || pendingSeek > clip.duration - 0.5 ? 0.025 : 0.3 / mediaSpeed;
      if (wanted < start - 0.3 || wanted > end - lead) continue;
      pendingSeek = undefined;
      readyToPlay = true;
      const target = Math.max(start, wanted);
      if (Math.abs(video.currentTime - target) > 0.015) video.currentTime = target;
      status.textContent = '';
      showFrame();
      playVideo();
      return;
    }
  }

  function reset(keepDownload = false, keepZoom = false) {
    if (!keepDownload || !downloadRequest) {
      downloadRequest?.abort();
      downloadRequest = undefined;
      downloadStatus.textContent = '';
      setDownloadLabel('הורדת קטע');
    }
    downloadClip = undefined;
    download.removeAttribute('aria-description');
    clearTimeout(waitingTimer);
    request?.abort();
    request = clip = pendingSeek = previewOffset = completed = receivedStart = receivedAt = streamFinished = undefined;
    retryAt = sourceGap = absoluteMediaClock = decoderRecovery = undefined;
    mediaSpeed = requestedSpeed = 1;
    readyToPlay = false;
    wantsPlay = true;
    video.pause();
    video.hidden = true;
    if (video.hasAttribute('src') || video.srcObject) {
      video.srcObject = null;
      video.removeAttribute('src');
      video.load();
    }
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = undefined;
    if (!keepZoom) zoom.reset();
    placeholder.hidden = false;
    placeholder.querySelector('p').textContent = initialPrompt;
    controls.hidden = true;
    download.hidden = !downloadRequest;
    status.textContent = '';
  }

  function prepareSeek() {
    const intent = video.ended || wantsPlay;
    reset(true, true);
    wantsPlay = intent;
    placeholder.querySelector('p').textContent = 'טוען את נקודת הזמן שנבחרה…';
  }

  async function play(next, path, offset = 0, reopen) {
    const intent = video.ended || wantsPlay;
    reset(true, true);
    const controller = request = new AbortController();
    clip = next;
    firstClipEnd = next.duration;
    pendingSeek = Math.min(Math.max(0, offset), next.duration - 0.15);
    startOffset = 0;
    wantsPlay = intent;
    renderIntent();
    const url = new URL(path, location.href);
    downloadClip = { url, reopen, duration: next.duration };
    download.setAttribute('aria-description', 'הקטע שנבחר · ' + recordingStamp.format(next.start * 1000));
    download.hidden = false;
    requestedSpeed = Math.max(1, Number(speed.value));
    if (requestedSpeed > 1) {
      url.searchParams.set('speed', requestedSpeed);
      url.searchParams.set('continuous', '1');
    }
    const continuous = url.searchParams.get('continuous') === '1';
    url.searchParams.set('stream', '1');
    url.searchParams.set('receipt', '1');
    if (offset > 0) url.searchParams.set('offset', Math.floor(offset * 1000));
    status.textContent = 'טוען הקלטה מהכרטיס…';
    placeholder.querySelector('p').textContent = 'טוען את נקודת הזמן שנבחרה…';
    controls.hidden = false;
    progress.max = next.duration;
    totalLabel.textContent = elapsed(next.duration);
    update();
    let source;
    let buffer;
    let init;
    let trimmedTo = 0;
    let batch = next;
    let windowUrl = url;
    let completion;
    let appendStarted;
    let previousFetchMs;
    const generation = window.homehubArchiveDiagnostics === true ? crypto.randomUUID() : undefined;
    let traceId;
    const diagnostic = window.homehubArchiveDiagnostics === true
      ? (stage, detail) => video.dispatchEvent(new CustomEvent('homehub-archive-measurement', {
        detail: { stage, generation, traceId, ...detail },
      }))
      : undefined;

    async function fetchWindow(signal) {
      try {
        return await checked(fetch(windowUrl, { signal }));
      } catch (error) {
        if (error.code !== 'sessionExpired' || !reopen || signal.aborted) throw error;
        status.textContent = 'מחדש את החיבור להקלטות…';
        const owner = await reopen();
        signal.throwIfAborted();
        url.searchParams.set('view', owner);
        windowUrl.searchParams.set('view', owner);
        return checked(fetch(windowUrl, { signal }));
      }
    }

    async function trim(signal, onQuota = false) {
      const played = video.currentTime;
      const before = Math.max(0, played - (onQuota ? 5 : archiveBackBuffer / mediaSpeed));
      if (before <= trimmedTo + (onQuota ? 0.5 : 15) ||
          !buffer.buffered.length || buffer.buffered.start(0) >= before) return false;
      await until(buffer, 'updateend', signal, () => buffer.remove(0, before));
      trimmedTo = before;
      return true;
    }

    async function append(chunk, signal) {
      try {
        await until(buffer, 'updateend', signal, () => buffer.appendBuffer(chunk));
      } catch (error) {
        if (error.name !== 'QuotaExceededError' || !await trim(signal, true)) throw error;
        await until(buffer, 'updateend', signal, () => buffer.appendBuffer(chunk));
      }
      await trim(signal);
    }

    try {
      let firstType;
      for (;;) {
        const initial = batch === next;
        appendStarted = false;
        traceId = undefined;
        const started = performance.now();
        let probation;
        const playbackSignal = AbortSignal.any([controller.signal,
          AbortSignal.timeout((Math.max(batch.duration + 25, continuous ? 330 : 85) + 6) * 1000)]);
        let signal = playbackSignal;
        if (!initial && !batch.progressive) {
          const end = video.buffered.length ? video.buffered.end(video.buffered.length - 1) : 0;
          const lead = (end - video.currentTime) / video.playbackRate * 1000;
          if (lead <= previousFetchMs) {
            diagnostic?.('join', { reason: 'insufficient-probation-lead' });
            break;
          }
          probation = AbortSignal.timeout(Math.ceil(lead));
          signal = AbortSignal.any([playbackSignal, probation]);
        }
        let response;
        try { response = await fetchWindow(signal); }
        catch (error) {
          if (!controller.signal.aborted && probation?.aborted) {
            diagnostic?.('join', { reason: 'probation-deadline' });
            break;
          }
          throw error;
        }
        signal.throwIfAborted();
        completion = {};
        if (diagnostic) {
          try {
            const id = JSON.parse(response.headers.get('X-Camera-Archive-Decision'))?.id;
            if (typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id)) traceId = id;
          } catch { /* Leave the request uncorrelated if the header is unavailable. */ }
        }
        const offsetMs = response.headers.get('X-Camera-Start-Offset') ?? '0';
        const batchOffset = Number(offsetMs) / 1000;
        const compression = Number(response.headers.get('X-Camera-Media-Speed'));
        const batchSpeed = compression === 4 || compression === 16 ? compression : 1;
        const framed = Boolean(response.headers.get('X-Camera-Video-Type'));
        const type = response.headers.get('X-Camera-Video-Type') || response.headers.get('Content-Type');
        const declaredEnd = Number(response.headers.get('X-Camera-Run-End'));
        const nativeBorders = diagnostic && response.headers.get('X-Camera-Native-Borders');
        const windowEnd = Number.isSafeInteger(declaredEnd) && declaredEnd > batch.start + batch.duration &&
          declaredEnd - batch.start <= 300 ? declaredEnd : batch.start + batch.duration;
        // Work in offsets from the first selected clip, before applying the
        // response's media compression. Independent windows restart at zero.
        const newOrigin = (batch.start - next.start + batchOffset - startOffset) / mediaSpeed;
        if (!initial) {
          const reason = !framed || type !== firstType ? 'type-mismatch'
            : batch.progressive && response.headers.get('X-Camera-Source-Clock') !== 'absolute' ? 'source-clock-unproven'
            : batchSpeed !== mediaSpeed ? 'speed-mismatch'
              : !/^\d{1,6}$/.test(offsetMs) ? 'invalid-offset'
                : !video.buffered.length ? 'empty-buffer'
                  : Math.abs(newOrigin - video.buffered.end(video.buffered.length - 1)) > boundaryTolerance ? 'buffer-boundary'
                    : undefined;
          if (reason) {
            diagnostic?.('join', { reason });
            await response.body.cancel();
            break;
          }
        }

        function extendProgress() {
          clip = { ...next, duration: windowEnd - next.start };
          progress.max = clip.duration;
          totalLabel.textContent = elapsed(clip.duration);
        }

        if (initial) {
          absoluteMediaClock = response.headers.get('X-Camera-Source-Clock') === 'absolute';
          if (absoluteMediaClock && response.headers.get('X-Camera-Archive-Media-Trial') === '1') {
            watchStalledArchive(controller.signal);
          }
          startOffset = batchOffset;
          mediaSpeed = batchSpeed;
          setPlaybackRate();
          extendProgress();
          if (type === 'video/mp4') {
            const chunks = [];
            let size = 0;
            for await (const chunk of mediaChunks(response.body, framed, completion)) {
              size += chunk.length;
              if (size > 256 * 1024 * 1024) throw new Error(cameraErrors.clipTooLarge);
              chunks.push(chunk);
            }
            signal.throwIfAborted();
            const file = new Blob(chunks, { type });
            if (!file.size) throw new Error(cameraErrors.clipIncomplete);
            objectUrl = URL.createObjectURL(file);
            diagnostic?.('source', { speed: mediaSpeed });
            video.src = objectUrl;
            completed = { end: windowEnd };
            break;
          }
          const Source = window.MediaSource || window.ManagedMediaSource;
          if (!type || !Source?.isTypeSupported(type)) throw new Error('הדפדפן אינו תומך בפורמט ההקלטה.');
          source = new Source();
          const opened = until(source, 'sourceopen', signal);
          video.disableRemotePlayback = true;
          diagnostic?.('source', { speed: mediaSpeed });
          if (Source === window.ManagedMediaSource) video.srcObject = source;
          else { objectUrl = URL.createObjectURL(source); video.src = objectUrl; }
          await opened;
          buffer = source.addSourceBuffer(type);
          firstType = type;
          source.duration = Math.max(0.1, (clip.duration - startOffset) / mediaSpeed);
        }

        const nextHeader = response.headers.get('X-Camera-Next-Window');
        let firstChunk = true;
        let incompatibleInit = false;
        let chunks = mediaChunks(response.body, framed, completion, Boolean(nextHeader) || !initial);
        if (!initial && !batch.progressive) {
          const held = [];
          let size = 0;
          let reason;
          try {
            for await (const chunk of chunks) {
              signal.throwIfAborted();
              size += chunk.length;
              if (size > provisionalLimit || completion.bytes > provisionalLimit) {
                reason = 'probation-capacity';
                break;
              }
              held.push(chunk);
            }
            signal.throwIfAborted();
          } catch (error) {
            if (controller.signal.aborted) throw error;
            reason = probation.aborted ? 'probation-deadline' : 'probation-interrupted';
          }
          reason ??= verifiedWindow(windowEnd, completion, batch, batchOffset);
          if (reason !== 'validated') {
            diagnostic?.('join', { reason });
            break;
          }
          chunks = held;
          signal = playbackSignal;
        }
        for await (const chunk of chunks) {
          signal.throwIfAborted();
          if (firstChunk) {
            firstChunk = false;
            if (initial) {
              if (nextHeader && chunk.length <= 64 * 1024) init = chunk.slice();
            } else {
              if (!identicalInit(init, chunk)) {
                incompatibleInit = true;
                diagnostic?.('join', { reason: 'init-mismatch' });
                break;
              }
              buffer.timestampOffset = newOrigin;
              extendProgress();
              source.duration = (clip.duration - startOffset) / mediaSpeed;
            }
          }
          await append(chunk, signal);
          if (!appendStarted) {
            appendStarted = true;
            diagnostic?.('append', { from: initial ? 0 : newOrigin });
            if (batchSpeed === 1 && /^[1-9]\d{0,2}(,[1-9]\d{0,2}){0,298}$/.test(nativeBorders)) {
              const from = initial ? 0 : newOrigin;
              const offsets = nativeBorders.split(',').map(Number);
              if (offsets.every((value, index) => value > (offsets[index - 1] ?? batchOffset) &&
                  value < windowEnd - batch.start)) {
                diagnostic('native-borders', { borders: offsets.map(value => from + value - batchOffset) });
              }
            }
          }
          if (receivedAt === undefined && video.buffered.length) {
            receivedStart = video.buffered.end(0);
            receivedAt = performance.now();
          }
          applySeek();
          if (status.textContent === waitingMessage) showBufferedGap();
          playVideo();
          update();
        }
        signal.throwIfAborted();
        if (firstChunk || incompatibleInit) {
          if (firstChunk) diagnostic?.('join', { reason: 'no-media' });
          if (initial) throw new Error(cameraErrors.clipIncomplete);
          break;
        }

        const report = completion.report;
        if (report?.timing && diagnostic) diagnostic('timing', { timing: report.timing });
        if (report?.speed === 1 && (report.maxGapMs > 750 ||
            (windowEnd - batch.start) * 1000 - report.lastMs > 1500 ||
            report.firstMs > (initial ? offset : 0) * 1000 + 1500)) {
          status.textContent = 'המצלמה העבירה קטע חלקי או עם פערים.';
        }
        const end = completion.next ?? windowEnd;
        const coveredUntil = batch.start + report?.lastMs / 1000;
        const missingTail = report?.speed === 1 && completion.next !== undefined && coveredUntil < windowEnd - 1.5;
        completed = { end, gapStart: missingTail ? coveredUntil : undefined };
        previousFetchMs = performance.now() - started;
        const decision = nextWindow(nextHeader, windowEnd, completion, batch, batchOffset);
        diagnostic?.('terminal', { reason: completion.terminal ?? 'unframed' });
        diagnostic?.('window', { reason: decision.next && !init ? 'init-missing-or-too-large' : decision.reason });
        if (!decision.next || !init) break;
        diagnostic?.('bytes', { bytes: completion.bytes ?? 0 });
        completion = undefined;
        while (decision.next.progressive &&
            (windowEnd - next.start - startOffset) / mediaSpeed - video.currentTime > archiveLookahead * video.playbackRate) {
          await until(video, 'timeupdate', controller.signal);
        }
        controller.signal.throwIfAborted();
        batch = decision.next;
        windowUrl = new URL(url);
        windowUrl.pathname = windowUrl.pathname.replace(/\d+$/, String(batch.start));
        windowUrl.searchParams.delete('offset');
      }
      streamFinished = true;
      if (source?.readyState === 'open') source.endOfStream();
      applySeek();
      playVideo();
      if (pendingSeek !== undefined && source) status.textContent = 'נקודת הזמן שבחרת נמצאת מעבר לחלק שהתקבל.';
    } catch (error) {
      if (request !== controller) return;
      diagnostic?.('terminal', { reason: completion?.terminal ?? (error.name === 'TimeoutError' ? 'timeout' : 'interrupted') });
      streamFinished = true;
      completed = undefined;
      if (source?.readyState === 'open' && !buffer?.updating) {
        try { source.endOfStream(); } catch { /* An append may be ending. */ }
      }
      if (controller.signal.reason === downloading) {
        if (readyToPlay) playVideo();
        else { wantsPlay = false; renderIntent(); }
        status.textContent = 'העברת ההקלטה הושהתה להכנת ההורדה.';
        return;
      }
      if (batch !== next && !appendStarted) retryAt = batch.start;
      controller.abort();
      if (!readyToPlay) {
        wantsPlay = false;
        renderIntent();
        placeholder.querySelector('p').textContent = 'ההקלטה לא נטענה';
      } else playVideo();
      status.textContent = error.name === 'TimeoutError' ? cameraErrors.timedOut
        : error.name === 'QuotaExceededError' ? 'מאגר הניגון מלא. נסו להפעיל מחדש מהנקודה הנוכחית.'
          : error instanceof TypeError ? cameraErrors.clipIncomplete : error.message;
      if (retryAt !== undefined) status.textContent += ' בסוף הקטע אפשר ללחוץ על נגן כדי לנסות שוב.';
    } finally {
      if (completion && request === controller) diagnostic?.('bytes', { bytes: completion.bytes ?? 0 });
    }
  }

  download.addEventListener('click', async () => {
    if (downloadRequest) {
      downloadRequest.abort();
      return;
    }
    if (!downloadClip) return;
    const { url: playback, reopen, duration } = downloadClip;
    const playbackRequest = request;
    const url = new URL(playback.pathname, playback);
    url.searchParams.set('download', '1');
    const view = playback.searchParams.get('view');
    if (view) url.searchParams.set('view', view);
    const controller = downloadRequest = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout((duration + 390) * 1000)]);
    setDownloadLabel('ביטול הורדה');
    downloadStatus.textContent = 'ממתין לחיבור למצלמה…';
    async function prepare() {
      signal.throwIfAborted();
      const response = await checked(fetch(url, { method: 'POST', headers: { 'X-Camera-Action': 'download' }, signal }));
      let pending = '';
      for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
        pending += part;
        const lines = pending.split('\n');
        pending = lines.pop();
        for (const line of lines) {
          const update = JSON.parse(line);
          if (update.ready) return;
          if (update.error) throw Object.assign(new Error(cameraErrors[update.error] ?? cameraErrors.clipIncomplete), { code: update.error });
          if (update.phase === 'waiting' && request === playbackRequest && !streamFinished) {
            // The camera has one archive lane. Keep already buffered media
            // playable while the original clip is fetched in that lane.
            playbackRequest.abort(downloading);
          }
          if (update.phase === 'reading') downloadStatus.textContent = 'קורא מהכרטיס · ' + megabytes.format(update.bytes / 1048576) + ' MiB';
          if (update.phase === 'verifying') downloadStatus.textContent = 'מאמת את הקובץ…';
        }
      }
      throw new Error(cameraErrors.clipIncomplete);
    }
    try {
      try { await prepare(); }
      catch (error) {
        if (error.code !== 'sessionExpired' || !reopen || signal.aborted) throw error;
        url.searchParams.set('view', await reopen());
        await prepare();
      }
      signal.throwIfAborted();
      url.searchParams.delete('view');
      const link = document.createElement('a');
      link.href = url;
      link.download = '';
      link.click();
      downloadStatus.textContent = 'הקובץ אומת ונשלח להורדה.';
    } catch (error) {
      if (downloadRequest === controller) downloadStatus.textContent = controller.signal.aborted
        ? 'הכנת ההורדה בוטלה.' : error.name === 'TimeoutError' ? cameraErrors.timedOut : error.message;
    } finally {
      if (downloadRequest === controller) {
        downloadRequest = undefined;
        download.hidden = !downloadClip;
        setDownloadLabel('הורדת קטע');
      }
    }
  });

  progress.addEventListener('input', () => {
    if (!clip) return;
    previewOffset = Math.min(Number(progress.value), clip.duration - 0.12);
    update();
  });
  progress.addEventListener('change', () => {
    if (!clip) return;
    const value = previewOffset ?? Number(progress.value);
    previewOffset = undefined;
    if (seekBuffered(clip.start + value)) return;
    const position = clip.start + value;
    onSeek(position);
  });
  progress.addEventListener('blur', () => {
    if (previewOffset === undefined) return;
    previewOffset = undefined;
    update();
  });

  function seekBuffered(instant) {
    if (!clip || !request || request.signal.aborted || instant < clip.start || instant >= clip.start + clip.duration) return false;
    const offset = Math.min(instant - clip.start, clip.duration - 0.12);
    const target = (offset - startOffset) / mediaSpeed;
    const buffered = video.buffered;
    const end = buffered.length ? buffered.end(buffered.length - 1) : 0;
    const covered = Array.from({ length: buffered.length }, (_, i) => i).some(i =>
      target >= buffered.start(i) - 0.015 && target <= buffered.end(i) - 0.025);
    if (!covered && (streamFinished || !buffered.length || target < end || target > end + 2 / mediaSpeed)) return false;
    sourceGap = decoderRecovery = undefined;
    renderIntent();
    pendingSeek = offset;
    readyToPlay = false;
    if (!covered) video.pause();
    status.textContent = 'טוען את נקודת הזמן…';
    applySeek();
    update();
    return true;
  }

  playPause.addEventListener('click', () => {
    if (decoderRecovery !== undefined) {
      const target = decoderRecovery;
      decoderRecovery = undefined;
      if (!seekBuffered(clip.start + startOffset + target * mediaSpeed)) {
        wantsPlay = false;
        renderIntent();
        status.textContent = 'טווח ההמשך כבר אינו זמין במאגר. בחרו נקודת זמן או המשיכו מהמיקום הנוכחי.';
      }
      return;
    }
    if (sourceGap !== undefined) {
      const instant = clip.start + startOffset + sourceGap * mediaSpeed;
      wantsPlay = true;
      if (!seekBuffered(instant)) {
        sourceGap = undefined;
        renderIntent();
        onSeek(instant);
      }
      return;
    }
    if ((!readyToPlay || video.ended) && request?.signal.aborted && clip) {
      wantsPlay = true;
      renderIntent();
      onSeek(retryAt ?? clip.start + currentOffset());
      return;
    }
    wantsPlay = !wantsPlay;
    renderIntent();
    if (!wantsPlay) video.pause();
    else if (readyToPlay) playVideo();
  });
  sound.addEventListener('click', () => {
    soundOn = !soundOn;
    syncSound();
  });
  function showBufferedGap() {
    if (!absoluteMediaClock || !wantsPlay || !readyToPlay || video.seeking ||
        video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA || sourceGap !== undefined || decoderRecovery !== undefined) return;
    const range = Array.from({ length: video.buffered.length }, (_, index) => index)
      .find(index => video.buffered.start(index) > video.currentTime + boundaryTolerance);
    if (range === undefined || range === 0) return;
    const previousEnd = video.buffered.end(range - 1);
    if (video.currentTime < video.buffered.start(range - 1) || previousEnd - video.currentTime > bufferedGapLookahead ||
        video.buffered.start(range) - previousEnd <= boundaryTolerance) return;
    sourceGap = video.buffered.start(range);
    video.pause();
    renderIntent();
    status.textContent = gapMessage;
  }

  function watchStalledArchive(signal) {
    if (!video.requestVideoFrameCallback) return;
    let frameCallback, lastFrame;
    function presented(now, frame) {
      lastFrame = { wall: now, media: frame.mediaTime };
      frameCallback = video.requestVideoFrameCallback(presented);
    }
    frameCallback = video.requestVideoFrameCallback(presented);
    const monitor = setInterval(() => {
      const now = performance.now();
      if (document.hidden || !wantsPlay || !readyToPlay || video.ended || video.paused ||
          video.seeking || sourceGap !== undefined || decoderRecovery !== undefined) {
        lastFrame = undefined;
        return;
      }
      if (lastFrame === undefined || now - lastFrame.wall < 2000 ||
          video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return;
      // The playback clock can advance past a frozen picture. Base explicit
      // recovery on the last presented frame, not that clock.
      const at = lastFrame.media;
      for (let i = 1; i < video.buffered.length; i++) {
        const start = video.buffered.start(i);
        if (at < video.buffered.start(i - 1) || at > video.buffered.end(i - 1) || start <= at ||
            start - video.buffered.end(i - 1) <= boundaryTolerance || video.buffered.end(i) - start < 0.15) continue;
        decoderRecovery = start + 0.04;
        video.pause();
        renderIntent();
        const seconds = new Intl.NumberFormat('he-IL', { maximumFractionDigits: 1 }).format(decoderRecovery - at);
        status.textContent = `הניגון נתקע. אפשר לדלג כ־${seconds} שניות לטווח הבא שבמאגר.`;
        break;
      }
    }, 250);
    signal.addEventListener('abort', () => {
      clearInterval(monitor);
      video.cancelVideoFrameCallback(frameCallback);
    }, { once: true });
  }

  for (const event of ['timeupdate', 'play', 'pause', 'ended']) video.addEventListener(event, update);
  video.addEventListener('waiting', () => {
    if (Number(speed.value) > 1 && wantsPlay && readyToPlay && !streamFinished && !video.seeking) {
      video.pause();
      status.textContent = scanMessage;
      return;
    }
    clearTimeout(waitingTimer);
    waitingTimer = setTimeout(() => {
      showBufferedGap();
      if (wantsPlay && readyToPlay && !status.textContent && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
        status.textContent = waitingMessage;
      }
    }, 450);
  });
  for (const event of ['playing', 'pause']) video.addEventListener(event, () => {
    clearTimeout(waitingTimer);
    if (status.textContent === waitingMessage) status.textContent = '';
  });
  video.addEventListener('ended', () => {
    const result = completed;
    completed = undefined;
    if (!result || !onEnded(result.end, result.gapStart)) {
      wantsPlay = false;
      renderIntent();
    }
  });
  for (const event of ['loadeddata', 'progress', 'canplay', 'seeked']) video.addEventListener(event, () => { applySeek(); showFrame(); playVideo(); update(); });
  return {
    play, prepareSeek, reset, seekBuffered,
    get instant() { return clip ? clip.start + currentOffset() : undefined; },
  };
}
