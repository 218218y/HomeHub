import { archiveBoundary } from './archive-coverage.js';
import { attachZoom } from './video-zoom.js';
import { mount } from './runtime.js';
import { savedCameraAudio } from './layout-preference.js';
import { bindMediaRecording } from './live-recording.js';

const archiveRecordingTab = crypto.randomUUID();

export const cameraErrors = {
  cameraOff: 'המצלמה כבויה. אפשר להפעיל אותה מהאריח.',
  powerUnverified: 'מצב ההפעלה לא אומת. בדקו שוב את מצב המצלמה.',
  cameraEventsUnavailable: 'סיווג האירועים מ־Xiaomi אינו זמין כרגע.',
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
  if (data.catalogStatus === 'stale') return 'מוצגת רשימת הקלטות שמורה. ניתן לרענן את רשימת ההקלטות.';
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
      const timer = setTimeout(() => controller.abort(new DOMException('Archive connection timed out', 'TimeoutError')), 25000);
      return current.ready = checked(fetch(path, { signal: controller.signal })).then(response => {
        clearTimeout(timer);
        void response.body?.pipeTo(new WritableStream(), { signal: controller.signal }).catch(() => {}).finally(released);
        return owner;
      }, error => {
        clearTimeout(timer);
        released();
        throw error;
      });
    },
  };
}

async function* mediaChunks(body, framed, completion, receiptLimit, separateInit = false) {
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
      if (size > (kind === 65 ? receiptLimit : 4 * 1024 * 1024) || finished) throw new Error(cameraErrors.clipIncomplete);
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
      else if (kind === 65 && completion.report === undefined) {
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
const boundaryFrameLookback = 0.25; // A final frame precedes the exclusive source end.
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

function playbackSpeed(controls, change, signal) {
  const trigger = controls.querySelector('.recording-speed');
  const menu = controls.querySelector('.recording-speed-menu');
  const options = [...menu.querySelectorAll('button')];
  menu.id = 'recording-speed-' + crypto.randomUUID();
  trigger.setAttribute('popovertarget', menu.id);
  trigger.setAttribute('aria-controls', menu.id);
  let value = 1;

  function update(rate) {
    value = Number(rate);
    trigger.textContent = value + '×';
    trigger.setAttribute('aria-label', 'מהירות צפייה ' + trigger.textContent);
    for (const option of options) option.setAttribute('aria-pressed', String(Number(option.value) === value));
  }

  function position() {
    if (!menu.matches(':popover-open')) return;
    const anchor = trigger.getBoundingClientRect();
    const { width, height } = menu.getBoundingClientRect();
    const left = anchor.right + width + 8 <= innerWidth - 8 ? anchor.right + 8 : anchor.left - width - 8;
    const top = anchor.top + (anchor.height - height) / 2;
    menu.style.left = Math.max(8, Math.min(left, innerWidth - width - 8)) + 'px';
    menu.style.top = Math.max(8, Math.min(top, innerHeight - height - 8)) + 'px';
  }

  function close() {
    if (menu.matches(':popover-open')) menu.hidePopover();
  }

  menu.addEventListener('beforetoggle', event => { menu.style.visibility = event.newState === 'open' ? 'hidden' : ''; });
  menu.addEventListener('toggle', event => {
    if (event.newState !== 'open') return;
    position();
    menu.style.visibility = '';
    menu.querySelector('[aria-pressed="true"]:enabled')?.focus({ preventScroll: true });
  });
  window.addEventListener('resize', position, { signal });
  window.addEventListener('scroll', position, { capture: true, passive: true, signal });
  const layout = new ResizeObserver(position);
  layout.observe(controls);
  signal?.addEventListener('abort', () => layout.disconnect(), { once: true });
  for (const option of options) option.addEventListener('click', () => {
    close();
    trigger.focus({ preventScroll: true });
    if (Number(option.value) === value) return;
    update(option.value);
    change();
  });
  update(value);
  return {
    get value() { return value; },
    set value(rate) { update(rate); },
    allowFast(allowed) { for (const option of options) option.disabled = !allowed && Number(option.value) > 1; },
    close,
  };
}

export function recordingPlayer({ screen, controls, status, onSeek, onPosition = () => {}, onEnded = () => false,
  onStopped = () => {}, onFrame = () => {}, onReady = () => {}, onFailure = () => {}, onTogglePlayback, signal }) {
  const video = screen.querySelector('video');
  const placeholder = screen.querySelector('.archive-placeholder');
  const playPause = controls.querySelector('.recording-play');
  const recoveryButton = document.createElement('button');
  recoveryButton.type = 'button';
  recoveryButton.className = 'button archive-recovery';
  recoveryButton.hidden = true;
  status.after(recoveryButton);
  const sound = controls.querySelector('.recording-audio');
  const speed = playbackSpeed(controls, changeSpeed, signal);
  const volume = controls.querySelector('.recording-volume');
  volume.addEventListener('input', () => { video.volume = Number(volume.value) / 100; });
  const zoom = attachZoom(screen, video, () => !video.hidden && video.videoWidth > 0);
  let request, clip, objectUrl, pendingSeek, completed, retryAt, lastPresented;
  let restartFrameWatch;
  let startOffset = 0, firstClipEnd = 0;
  let mediaSpeed = 1, requestedSpeed = 1, continuousRate = 1, clipRate = 1, continuous = true;
  let receivedStart, receivedAt, streamFinished;
  let soundOn = savedCameraAudio();
  let autoplayMuted = false;
  let wantsPlay = true;
  let readyToPlay = false;
  let reportedReady = false, held = false, sharedRate = false, sharedPlaying;
  let waitingTimer, sourceGap, absoluteMediaClock, decoderRecovery, lastAutomaticRecovery;
  let captureSource, captureEnd, captureHint;
  const captureButton = controls.querySelector('.recording-capture');
  const capturePanel = screen.querySelector('.archive-capture-status');
  const recording = captureButton && capturePanel && bindMediaRecording(captureButton, capturePanel, archiveRecordingTab, {
    source: () => captureSource?.mediaMs === undefined ? undefined : captureSource,
    includeAudio: () => document.getElementById('record-source-audio')?.checked ?? true,
    unavailable: () => captureHint && (Number(speed.value) === 1 ? captureHint : 'הקלטה זמינה במהירות 1×'),
    label: 'הקלט צפייה מהארכיון',
  });
  const gapMessage = 'הניגון נעצר בין טווחים שנטענו. אפשר להמשיך מהתמונה הזמינה הבאה.';
  const waitingMessage = 'ממתין להמשך ההקלטה…';
  const scanMessage = 'מכין רצף לצפייה מהירה…';
  const slowScanMessage = 'הקריאה איטית מהקצב שנבחר. הצפייה תימשך כשהמאגר יספיק.';
  const recoveringMessage = 'מחדש ניגון מהתמונה האחרונה…';
  const initialPrompt = placeholder.querySelector('p').textContent;

  function retireCapture() {
    if (!captureSource) return;
    const { generation, camera, view } = captureSource;
    // stop() snapshots the last presented frame before the source can change.
    void recording.stop().finally(() => fetch('/api/live-recordings/' + camera + '/release', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'live-recording' },
      body: JSON.stringify({ id: generation, generation, view, tab: archiveRecordingTab }), keepalive: true,
      signal: AbortSignal.timeout(4500),
    }).catch(() => {}));
    captureSource = captureEnd = undefined;
    captureHint = 'בחרו מחדש את הקטע כדי להקליט ממנו';
    recording.render();
  }
  if (recording) window.addEventListener('pagehide', retireCapture, { signal });

  function currentOffset() {
    if (pendingSeek !== undefined) return pendingSeek;
    if (decoderRecovery) return decoderRecovery.from * mediaSpeed + startOffset;
    if (absoluteMediaClock && lastPresented !== undefined) return lastPresented - clip.start;
    return video.currentTime * mediaSpeed + startOffset;
  }

  function syncSound() {
    sound.disabled = Number(speed.value) > 1;
    video.muted = sound.disabled || !soundOn || autoplayMuted;
    volume.hidden = video.muted;
    sound.setAttribute('aria-pressed', String(!video.muted));
    sound.title = sound.disabled ? 'צפייה מהירה ללא שמע' : autoplayMuted ? 'הדפדפן חסם שמע אוטומטי — לחצו להפעלה' : '';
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

  function changeSpeed() {
    retireCapture();
    recording?.render();
    interruptDecoderRecovery();
    const rate = Number(speed.value);
    if (continuous) continuousRate = rate;
    else clipRate = rate;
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
  }

  function renderIntent() {
    const action = decoderRecovery?.phase ? undefined : decoderRecovery?.action ??
      (sourceGap !== undefined ? 'המשך אחרי הפער' : undefined);
    recoveryButton.hidden = action === undefined;
    recoveryButton.textContent = action ?? '';
    const playing = sharedPlaying ?? wantsPlay;
    const label = (playing ? 'השהה' : 'נגן') + (sharedPlaying === undefined ? '' : ' הכול');
    if (playPause.getAttribute('aria-label') === label) return;
    playPause.setAttribute('aria-label', label);
    playPause.querySelector('use').setAttribute('href', '/assets/icons.svg#' + (playing ? 'pause' : 'play'));
  }

  function update() {
    if (!clip) return;
    if (readyToPlay && pendingSeek === undefined) onPosition(clip.start + Math.min(currentOffset(), clip.duration));
  }

  function showFrame() {
    if (!readyToPlay || video.seeking || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    if (video.hidden) {
      video.hidden = false;
      placeholder.hidden = true;
      onFrame();
    }
    if (!reportedReady) {
      reportedReady = true;
      onReady();
    }
  }

  function playbackDiagnostic(reason, detail = {}) {
    if (window.homehubArchiveDiagnostics !== true) return;
    video.dispatchEvent(new CustomEvent('homehub-archive-measurement', {
      detail: { stage: 'playback-state', reason, wantsPlay, readyToPlay, streamFinished: !!streamFinished, ...detail },
    }));
  }

  function playVideo() {
    if (held || !wantsPlay || !readyToPlay || !video.paused || sourceGap !== undefined ||
        decoderRecovery && decoderRecovery.phase !== 'playing') return;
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
    const attempt = decoderRecovery?.phase === 'playing' ? decoderRecovery : undefined;
    void video.play().catch(error => {
      if (request !== current) return;
      playbackDiagnostic('play-rejected', { denied: error.name === 'NotAllowedError' });
      if (error.name === 'NotAllowedError' && wantsPlay && readyToPlay) {
        if (!video.muted) {
          autoplayMuted = true;
          syncSound();
          playVideo();
          return;
        }
        wantsPlay = false;
        if (attempt === decoderRecovery) interruptDecoderRecovery();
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

  function rejectUncoveredSeek() {
    // MSE can finish an append before the video element has processed metadata.
    if (!streamFinished || pendingSeek === undefined || video.readyState < HTMLMediaElement.HAVE_METADATA ||
        !video.buffered.length || request?.signal.aborted) return;
    status.textContent = 'נקודת הזמן שבחרת נמצאת מעבר לחלק שהתקבל.';
    onFailure(status.textContent);
  }

  function reset(keepZoom = false) {
    speed.close();
    retireCapture();
    captureHint = undefined;
    recording?.render();
    clearTimeout(waitingTimer);
    clearTimeout(decoderRecovery?.timer);
    request?.abort();
    request = clip = pendingSeek = completed = receivedStart = receivedAt = streamFinished = undefined;
    retryAt = sourceGap = absoluteMediaClock = decoderRecovery = lastPresented = lastAutomaticRecovery = undefined;
    mediaSpeed = requestedSpeed = 1;
    readyToPlay = false;
    reportedReady = false;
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
    renderIntent();
    status.textContent = '';
  }

  function prepareSeek() {
    const intent = video.ended || wantsPlay;
    reset(true);
    wantsPlay = intent;
    placeholder.querySelector('p').textContent = 'טוען את נקודת הזמן שנבחרה…';
  }

  function invalidatePresentedFrame() {
    lastPresented = undefined;
    restartFrameWatch?.();
  }

  async function play(next, path, offset = 0, reopen, captureCamera) {
    const intent = video.ended || wantsPlay;
    reset(true);
    const controller = request = new AbortController();
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        retireCapture();
        if (sourceGap) sourceGap.interrupted = true;
        if (decoderRecovery) {
          wantsPlay = false;
          interruptDecoderRecovery();
          renderIntent();
        }
      } else resumeFilledGap();
    }, { signal: controller.signal });
    clip = next;
    firstClipEnd = next.duration;
    pendingSeek = Math.min(Math.max(0, offset), next.duration - 0.15);
    startOffset = 0;
    wantsPlay = intent;
    renderIntent();
    const url = new URL(path, location.href);
    continuous = url.searchParams.get('continuous') === '1';
    speed.allowFast(continuous);
    speed.value = String(sharedRate ? 1 : continuous ? continuousRate : clipRate);
    captureHint = captureCamera && (video.requestVideoFrameCallback ? 'ממתין לתמונה מההקלטה' : 'הדפדפן אינו מספק אישור הצגת תמונה');
    recording?.render();
    syncSound();
    requestedSpeed = Math.max(1, Number(speed.value));
    if (requestedSpeed > 1) url.searchParams.set('speed', requestedSpeed);
    url.searchParams.set('stream', '1');
    url.searchParams.set('receipt', '1');
    if (offset > 0) url.searchParams.set('offset', Math.floor(offset * 1000));
    status.textContent = 'טוען הקלטה מהכרטיס…';
    placeholder.querySelector('p').textContent = 'טוען את נקודת הזמן שנבחרה…';
    controls.hidden = false;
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
    let consumedMediaBytes = 0;
    let reportConsumptionAt = 0;
    const generation = window.homehubArchiveDiagnostics === true ? crypto.randomUUID() : undefined;
    let traceId, diagnosedReport;
    let measurementWindow = 0;
    const diagnostic = window.homehubArchiveDiagnostics === true
      ? (stage, detail) => video.dispatchEvent(new CustomEvent('homehub-archive-measurement', {
        detail: { stage, generation, traceId, measurementWindow, ...detail },
      }))
      : undefined;

    function diagnoseReceipt(report, windowEnd, batchOffset) {
      if (!diagnostic || !report || diagnosedReport === report) return;
      diagnosedReport = report;
      if (Number.isSafeInteger(windowEnd)) diagnostic('source-receipt', {
        receipt: report, start: batch.start, end: windowEnd, offset: Math.round(batchOffset * 1000),
        outcome: { terminal: completion.terminal, next: completion.next ?? null },
      });
      if (report.timing) diagnostic('timing', { timing: report.timing });
      if (report.inputEvidence) diagnostic('input', { evidence: report.inputEvidence });
      if (report.nativeStop) diagnostic('producer-stop', { stop: report.nativeStop });
    }

    async function fetchWindow(signal, initial) {
      const headers = initial && captureCamera && recording && video.requestVideoFrameCallback && Number(speed.value) === 1
        ? { 'X-Camera-Capture-Tab': archiveRecordingTab } : undefined;
      try {
        return await checked(fetch(windowUrl, { signal, headers }));
      } catch (error) {
        if (error.code !== 'sessionExpired' || !reopen || signal.aborted) throw error;
        status.textContent = 'מחדש את החיבור להקלטות…';
        const owner = await reopen();
        signal.throwIfAborted();
        url.searchParams.set('view', owner);
        windowUrl.searchParams.set('view', owner);
        return checked(fetch(windowUrl, { signal, headers }));
      }
    }

    async function trim(signal, onQuota = false) {
      const played = decoderRecovery?.from ?? (absoluteMediaClock && lastPresented !== undefined
        ? (lastPresented - clip.start - startOffset) / mediaSpeed : video.currentTime);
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
        measurementWindow++;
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
        try { response = await fetchWindow(signal, initial); }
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
        const receiptLimit = diagnostic && response.headers.get('X-Camera-Archive-Receipt-Version') === '2' ? 4096 : 1024;
        const type = response.headers.get('X-Camera-Video-Type') || response.headers.get('Content-Type');
        const declaredEnd = Number(response.headers.get('X-Camera-Run-End'));
        const nativeBorders = diagnostic && response.headers.get('X-Camera-Native-Borders');
        const windowEnd = continuous && Number.isSafeInteger(declaredEnd) && declaredEnd > batch.start + batch.duration &&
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
        }

        if (initial) {
          const sourceId = response.headers.get('X-Camera-Recording-Source');
          const view = windowUrl.searchParams.get('view');
          if (recording && captureCamera && view && type !== 'video/mp4' && batchSpeed === 1 &&
              /^[a-f0-9-]{36}$/.test(sourceId ?? '')) {
            captureSource = { camera: captureCamera, view, generation: sourceId, audio: /(?:flac|opus|mp4a)/i.test(type) };
          } else if (captureCamera && video.requestVideoFrameCallback) {
            captureHint = 'הקטע הזה אינו זמין להקלטה מתוך הצפייה';
            recording?.render();
          }
          absoluteMediaClock = response.headers.get('X-Camera-Source-Clock') === 'absolute';
          watchFrames(controller.signal, absoluteMediaClock && response.headers.get('X-Camera-Archive-Media-Trial') === '1');
          startOffset = batchOffset;
          mediaSpeed = batchSpeed;
          setPlaybackRate();
          extendProgress();
          if (type === 'video/mp4') {
            const chunks = [];
            let size = 0;
            for await (const chunk of mediaChunks(response.body, framed, completion, receiptLimit)) {
              size += chunk.length;
              if (size > 256 * 1024 * 1024) throw new Error(cameraErrors.clipTooLarge);
              chunks.push(chunk);
            }
            signal.throwIfAborted();
            const file = new Blob(chunks, { type });
            if (!file.size) throw new Error(cameraErrors.clipIncomplete);
            objectUrl = URL.createObjectURL(file);
            diagnostic?.('source', { speed: mediaSpeed, sourceAt: next.start + startOffset });
            video.src = objectUrl;
            if (continuous) completed = archiveBoundary(batch, windowEnd, offset, completion);
            break;
          }
          const Source = window.MediaSource || window.ManagedMediaSource;
          if (!type || !Source?.isTypeSupported(type)) throw new Error('הדפדפן אינו תומך בפורמט ההקלטה.');
          source = new Source();
          const opened = until(source, 'sourceopen', signal);
          video.disableRemotePlayback = true;
          diagnostic?.('source', { speed: mediaSpeed, sourceAt: next.start + startOffset });
          if (Source === window.ManagedMediaSource) video.srcObject = source;
          else { objectUrl = URL.createObjectURL(source); video.src = objectUrl; }
          await opened;
          buffer = source.addSourceBuffer(type);
          firstType = type;
          source.duration = Math.max(0.1, (clip.duration - startOffset) / mediaSpeed);
        }

        const nextHeader = continuous ? response.headers.get('X-Camera-Next-Window') : null;
        let firstChunk = true;
        let incompatibleInit = false;
        let chunks = mediaChunks(response.body, framed, completion, receiptLimit, Boolean(nextHeader) || !initial);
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
          if (diagnostic) {
            consumedMediaBytes += chunk.length;
            const now = performance.now();
            if (now >= reportConsumptionAt) {
              diagnostic('consumed', { bytes: consumedMediaBytes });
              reportConsumptionAt = now + 1000;
            }
          }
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
              if (captureSource && captureEnd === undefined) captureEnd = newOrigin;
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
          resumeFilledGap();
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
        diagnoseReceipt(report, windowEnd, batchOffset);
        resumeFilledGap();
        if (report?.speed === 1 && (report.maxGapMs > 750 ||
            (windowEnd - batch.start) * 1000 - report.lastMs > 1500 ||
            report.firstMs > (initial ? offset : 0) * 1000 + 1500)) {
          status.textContent = 'המצלמה העבירה קטע חלקי או עם פערים.';
        }
        if (continuous) completed = archiveBoundary(batch, windowEnd, initial ? offset : 0, completion);
        previousFetchMs = performance.now() - started;
        const decision = nextWindow(nextHeader, windowEnd, completion, batch, batchOffset);
        diagnostic?.('terminal', { reason: completion.terminal ?? 'unframed' });
        diagnostic?.('window', { reason: decision.next && !init ? 'init-missing-or-too-large' : decision.reason });
        if (!completed?.verifiedEnd || !decision.next || !init) break;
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
      rejectUncoveredSeek();
    } catch (error) {
      if (request !== controller || controller.signal.aborted) return;
      diagnoseReceipt(completion?.report);
      diagnostic?.('terminal', { reason: completion?.terminal ?? (error.name === 'TimeoutError' ? 'timeout' : 'interrupted') });
      streamFinished = true;
      completed = undefined;
      if (source?.readyState === 'open' && !buffer?.updating) {
        try { source.endOfStream(); } catch { /* An append may be ending. */ }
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
      onFailure(status.textContent);
    } finally {
      if (request === controller) {
        if (completion) diagnostic?.('bytes', { bytes: completion.bytes ?? 0 });
        diagnostic?.('consumed', { bytes: consumedMediaBytes });
      }
    }
  }

  function seekBuffered(instant) {
    if (!clip || !request || request.signal.aborted || instant < clip.start || instant >= clip.start + clip.duration) return false;
    const offset = Math.min(instant - clip.start, clip.duration - 0.12);
    const target = (offset - startOffset) / mediaSpeed;
    const buffered = video.buffered;
    const end = buffered.length ? buffered.end(buffered.length - 1) : 0;
    const covered = Array.from({ length: buffered.length }, (_, i) => i).some(i =>
      target >= buffered.start(i) - 0.015 && target <= buffered.end(i) - 0.025);
    if (!covered && (streamFinished || !buffered.length || target < end || target > end + 2 / mediaSpeed)) return false;
    retireCapture();
    clearTimeout(waitingTimer);
    clearTimeout(decoderRecovery?.timer);
    sourceGap = decoderRecovery = undefined;
    lastAutomaticRecovery = undefined;
    renderIntent();
    pendingSeek = offset;
    readyToPlay = false;
    reportedReady = false;
    invalidatePresentedFrame();
    if (!covered) video.pause();
    status.textContent = 'טוען את נקודת הזמן…';
    applySeek();
    update();
    return true;
  }

  recoveryButton.addEventListener('click', () => {
    if (decoderRecovery) {
      // An eviction or append may change the available action between
      // rendering the button and the click. Never reinterpret a click as a skip.
      if (refreshDecoderRecovery()) return;
      const target = decoderRecovery.replay ? decoderRecovery.from : decoderRecovery.to;
      decoderRecovery = undefined;
      wantsPlay = true;
      if (!seekBuffered(clip.start + startOffset + target * mediaSpeed)) {
        wantsPlay = false;
        renderIntent();
        status.textContent = 'טווח ההמשך כבר אינו זמין במאגר. בחרו נקודת זמן או המשיכו מהמיקום הנוכחי.';
      }
      return;
    }
    if (sourceGap !== undefined) {
      const instant = clip.start + startOffset + sourceGap.to * mediaSpeed;
      wantsPlay = true;
      if (!seekBuffered(instant)) {
        sourceGap = undefined;
        renderIntent();
        onSeek(instant);
      }
      return;
    }
  });

  playPause.addEventListener('click', () => {
    if (sharedPlaying !== undefined) { onTogglePlayback?.(); return; }
    if ((video.ended || (!readyToPlay && request?.signal.aborted)) && clip) {
      wantsPlay = true;
      renderIntent();
      onSeek(retryAt ?? (video.ended && !continuous ? clip.start : clip.start + currentOffset()));
      return;
    }
    wantsPlay = !wantsPlay;
    renderIntent();
    if (!wantsPlay) {
      interruptDecoderRecovery();
      playbackDiagnostic('user-pause');
      video.pause();
    }
    else if (readyToPlay) playVideo();
  });
  sound.addEventListener('click', () => {
    soundOn = video.muted;
    autoplayMuted = false;
    syncSound();
    if (soundOn && wantsPlay && readyToPlay) playVideo();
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
    video.pause();
    sourceGap = { from: previousEnd, to: video.buffered.start(range), cursor: video.currentTime, interrupted: document.hidden };
    playbackDiagnostic('buffered-gap', { from: sourceGap.from, to: sourceGap.to });
    renderIntent();
    status.textContent = gapMessage;
  }

  function resumeFilledGap() {
    if (!request || request.signal.aborted) return;
    refreshDecoderRecovery();
    tryDecoderRecovery();
    if (!sourceGap || document.hidden || !readyToPlay ||
        video.seeking || video.ended || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    const { cursor, from, to, interrupted } = sourceGap;
    const at = video.currentTime;
    // Cover the paused position and both edges in the same buffered range.
    // Edge can stay in HAVE_CURRENT_DATA while paused even after the ranges
    // join. Try playing from that position without a seek or clock change.
    if (Math.abs(at - cursor) > 0.015 ||
        !bufferedThrough(Math.min(at, from), Math.max(at, to))) return;
    sourceGap = undefined;
    if (interrupted) wantsPlay = false;
    if (status.textContent === gapMessage) status.textContent = '';
    playbackDiagnostic('buffered-gap-filled', { from, to });
    renderIntent();
    playVideo();
  }

  function bufferedThrough(from, to) {
    const ranges = video.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= from && ranges.end(i) > to) return true;
    }
    return false;
  }

  function refreshDecoderRecovery() {
    if (!decoderRecovery || decoderRecovery.phase) return false;
    const { from, to } = decoderRecovery;
    const replay = bufferedThrough(from, to);
    if (decoderRecovery.replay === replay) return false;
    decoderRecovery.replay = replay;
    decoderRecovery.action = replay ? 'נגן מהתמונה האחרונה' :
      decoderRecovery.contiguous ? undefined : 'דלג לטווח הבא';
    const seconds = new Intl.NumberFormat('he-IL', { maximumFractionDigits: 1 }).format(to - from);
    status.textContent = replay ? 'אפשר לחדש מהתמונה האחרונה שהוצגה.'
      : decoderRecovery.contiguous ? 'הטווח כבר אינו זמין במאגר. בחרו שוב נקודת זמן.'
        : `הניגון נתקע. אפשר לדלג כ־${seconds} שניות לטווח הבא שבמאגר.`;
    renderIntent();
    return true;
  }

  function tryDecoderRecovery() {
    const recovery = decoderRecovery;
    if (!recovery?.replay || recovery.phase || recovery.interrupted || !request || request.signal.aborted ||
        !wantsPlay || document.hidden || video.seeking || video.ended || !readyToPlay || Number(speed.value) > 1 ||
        video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
        (lastAutomaticRecovery !== undefined && recovery.from <= lastAutomaticRecovery + 0.25) ||
        !bufferedThrough(recovery.from, recovery.to)) return;
    lastAutomaticRecovery = recovery.from;
    video.pause();
    recovery.phase = Math.abs(video.currentTime - recovery.from) > 0.015 ? 'seeking' : 'playing';
    status.textContent = recoveringMessage;
    renderIntent();
    playbackDiagnostic('decoder-recovery-start', { from: recovery.from, to: recovery.to });
    recovery.started = performance.now();
    recovery.timer = setTimeout(() => {
      if (decoderRecovery === recovery) interruptDecoderRecovery();
    }, 2200);
    if (recovery.phase === 'playing') {
      playVideo();
      return;
    }
    try { video.currentTime = recovery.from; }
    catch { interruptDecoderRecovery(); }
  }

  function interruptDecoderRecovery() {
    if (!decoderRecovery) return;
    decoderRecovery.interrupted = true;
    if (!decoderRecovery.phase) return;
    clearTimeout(decoderRecovery.timer);
    decoderRecovery.phase = decoderRecovery.replay = undefined;
    video.pause();
    refreshDecoderRecovery();
    playbackDiagnostic('decoder-recovery-stopped', { from: decoderRecovery.from, to: decoderRecovery.to });
  }

  function watchFrames(signal, monitorGaps) {
    if (!video.requestVideoFrameCallback) return;
    let frameCallback, lastFrame;
    let revision = 0;
    function schedule() {
      const scheduledRevision = revision;
      frameCallback = video.requestVideoFrameCallback((now, frame) => {
        if (signal.aborted || scheduledRevision !== revision) return;
        if (readyToPlay && !video.seeking && Number.isFinite(frame.mediaTime)) {
          lastFrame = { wall: now, media: frame.mediaTime };
          lastPresented = clip.start + startOffset + frame.mediaTime * mediaSpeed;
          if (captureSource && !document.hidden) {
            if (captureEnd !== undefined && frame.mediaTime >= captureEnd) retireCapture();
            else {
              const first = captureSource.mediaMs === undefined;
              captureSource.mediaMs = Math.max(0, Math.round(frame.mediaTime * 1000));
              if (first) recording.render();
            }
          }
          if (decoderRecovery?.phase === 'playing' && frame.mediaTime > decoderRecovery.from + 0.015) {
            if (frame.mediaTime <= decoderRecovery.from + 0.25 && !video.paused && wantsPlay && !document.hidden) {
              clearTimeout(decoderRecovery.timer);
              playbackDiagnostic('decoder-recovered', { from: decoderRecovery.from, to: frame.mediaTime,
                elapsedMs: Math.round(now - decoderRecovery.started) });
              decoderRecovery = undefined;
              if (status.textContent === recoveringMessage) status.textContent = '';
              renderIntent();
            } else interruptDecoderRecovery();
          }
        }
        schedule();
      });
    }
    function restart() {
      revision++;
      lastFrame = undefined;
      video.cancelVideoFrameCallback(frameCallback);
      schedule();
    }
    restartFrameWatch = restart;
    schedule();
    const monitor = setInterval(() => {
      const now = performance.now();
      if (document.hidden || !wantsPlay || !readyToPlay || video.ended || video.paused ||
          video.seeking || sourceGap !== undefined || decoderRecovery !== undefined || Number(speed.value) > 1) {
        lastFrame = undefined;
        return;
      }
      if (lastFrame === undefined || now - lastFrame.wall < 2000 / Math.min(1, video.playbackRate)) return;
      // The playback clock can advance past a frozen picture. Base explicit
      // recovery on the last presented frame, not that clock.
      const at = lastFrame.media;
      const continuation = Math.max(at + 0.4, video.currentTime);
      if (bufferedThrough(at, continuation)) {
        decoderRecovery = { from: at, to: continuation, contiguous: true };
        video.pause();
        refreshDecoderRecovery();
        tryDecoderRecovery();
        return;
      }
      if (!monitorGaps || video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return;
      for (let i = 1; i < video.buffered.length; i++) {
        const start = video.buffered.start(i);
        if (at < video.buffered.start(i - 1) || at > video.buffered.end(i - 1) || start <= at ||
            start - video.buffered.end(i - 1) <= boundaryTolerance || video.buffered.end(i) - start < 0.15) continue;
        const to = start + 0.04;
        decoderRecovery = { from: at, to };
        playbackDiagnostic('decoder-stall', { from: at, to });
        video.pause();
        refreshDecoderRecovery();
        break;
      }
    }, 250);
    signal.addEventListener('abort', () => {
      clearInterval(monitor);
      clearTimeout(decoderRecovery?.timer);
      video.cancelVideoFrameCallback(frameCallback);
      if (restartFrameWatch === restart) restartFrameWatch = undefined;
    }, { once: true });
  }

  video.addEventListener('seeking', () => {
    if (captureSource?.mediaMs !== undefined) retireCapture();
    if (sourceGap) sourceGap.interrupted = true;
    invalidatePresentedFrame();
  });
  video.addEventListener('seeked', () => {
    if (decoderRecovery?.phase !== 'seeking' || request?.signal.aborted) return;
    const { from, to } = decoderRecovery;
    if (!wantsPlay || document.hidden || !bufferedThrough(from, to) || Math.abs(video.currentTime - from) > 0.08) {
      interruptDecoderRecovery();
      return;
    }
    decoderRecovery.phase = 'playing';
    playVideo();
  });
  for (const event of ['timeupdate', 'play', 'pause', 'ended']) video.addEventListener(event, update);
  video.addEventListener('waiting', () => {
    if (Number(speed.value) > 1 && wantsPlay && readyToPlay && !streamFinished && !video.seeking) {
      playbackDiagnostic('scan-buffering');
      video.pause();
      status.textContent = scanMessage;
      return;
    }
    clearTimeout(waitingTimer);
    const waitingRequest = request;
    waitingTimer = setTimeout(() => {
      if (waitingRequest !== request || waitingRequest?.signal.aborted) return;
      showBufferedGap();
      if (wantsPlay && readyToPlay && !status.textContent && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
        status.textContent = waitingMessage;
      }
    }, 450);
  });
  video.addEventListener('canplay', resumeFilledGap);
  for (const event of ['playing', 'pause']) video.addEventListener(event, () => {
    clearTimeout(waitingTimer);
    if (status.textContent === waitingMessage) status.textContent = '';
  });
  video.addEventListener('ended', () => {
    if (!video.ended || !clip) return;
    retireCapture();
    let result = completed;
    completed = undefined;
    if (result?.verifiedEnd !== undefined && (!readyToPlay || video.seeking || decoderRecovery || lastPresented === undefined ||
        lastPresented < result.verifiedEnd - boundaryFrameLookback || lastPresented > result.verifiedEnd + boundaryTolerance)) {
      result = { unverified: true, nextCandidate: result.verifiedEnd };
    }
    if (result?.unverified) retryAt ??= clip.start + startOffset;
    if (window.homehubArchiveDiagnostics === true) {
      const reason = result?.unverified ? 'unverified' : result?.gapStart !== undefined ? 'source-gap'
        : result?.verifiedEnd !== undefined ? 'verified-boundary' : 'unknown';
      video.dispatchEvent(new CustomEvent('homehub-archive-measurement', {
        detail: { stage: 'presentation-end', reason },
      }));
    }
    if (!result || !onEnded(result)) {
      wantsPlay = false;
      renderIntent();
      onStopped();
    }
  });
  video.addEventListener('error', () => {
    if (!request || request.signal.aborted || !video.error) return;
    retireCapture();
    request.abort();
    wantsPlay = false;
    renderIntent();
    status.textContent = cameraErrors.clipIncomplete;
    onFailure(status.textContent);
  });
  for (const event of ['loadedmetadata', 'loadeddata', 'progress', 'canplay', 'seeked']) video.addEventListener(event, () => {
    applySeek();
    rejectUncoveredSeek();
    showFrame();
    playVideo();
    update();
  });
  return {
    play, prepareSeek, reset, seekBuffered,
    hold(value) {
      if (held === value) return;
      held = value;
      if (held) video.pause();
      else playVideo();
    },
    set sharedRate(value) { sharedRate = value; },
    set sharedPlaying(value) { sharedPlaying = value; renderIntent(); },
    get rates() { return { continuous: continuousRate, clip: clipRate }; },
    set rates(value) {
      continuousRate = value.continuous;
      clipRate = value.clip;
      speed.value = String(continuous ? continuousRate : clipRate);
      syncSound();
      setPlaybackRate();
    },
    catchUp(at) {
      if (held || !wantsPlay || !readyToPlay || !clip || video.seeking || video.ended ||
          sourceGap || decoderRecovery || at - (clip.start + currentOffset()) < 1.5) return;
      const target = (at - clip.start - startOffset) / mediaSpeed;
      for (let i = 0; i < video.buffered.length; i++) {
        if (target < video.buffered.start(i) || target + 0.35 > video.buffered.end(i)) continue;
        // Only correct within verified, already buffered media. Never jump a source gap.
        if (video.currentTime < video.buffered.start(i) - 0.015) return;
        invalidatePresentedFrame();
        video.currentTime = target;
        return;
      }
    },
    releaseRead() { request?.abort(); },
    get presentedInstant() { return lastPresented; },
    get reading() { return Boolean(request && !request.signal.aborted && !streamFinished); },
    get intent() { return wantsPlay; },
    set intent(value) {
      wantsPlay = value;
      if (!wantsPlay) { interruptDecoderRecovery(); video.pause(); }
      renderIntent();
    },
    get sound() { return { enabled: soundOn, volume: video.volume }; },
    set sound({ enabled, volume: level }) {
      soundOn = enabled;
      autoplayMuted = false;
      video.volume = level;
      volume.value = String(Math.round(level * 100));
      syncSound();
    },
    get instant() { return clip ? clip.start + currentOffset() : undefined; },
  };
}
