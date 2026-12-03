import { cameraErrors, checked } from './recording-player.js';

const stamp = new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'medium' });
const mb = new Intl.NumberFormat('he-IL', { maximumFractionDigits: 1 });
function elapsed(seconds) {
  const at = Math.max(0, Math.floor(seconds));
  return Math.floor(at / 60) + ':' + String(at % 60).padStart(2, '0');
}

export function archiveExport(workspace, { play, continuePlayback, reading, suspend }) {
  const element = selector => workspace.querySelector(selector);
  const strip = element('.archive-export');
  const download = element('.archive-download');
  const span = download.querySelector('span');
  const status = element('.archive-download-status');
  const confirm = element('.archive-export-confirm');
  const resume = element('.archive-clip-continue');
  const progress = element('.recording-progress input');
  const time = element('.archive-export-stamp');
  let selected, request, pending, pinned, scrubbing;
  let revision = 0;

  function label(value) {
    span.textContent = value;
    download.setAttribute('aria-label', value);
    download.title = value;
  }
  function renderOffset(value) {
    if (!selected) return;
    const offset = Math.min(Math.max(value, 0), selected.clip.duration);
    progress.value = String(offset);
    progress.style.setProperty('--played', 100 * offset / selected.clip.duration + '%');
    progress.setAttribute('aria-valuetext', elapsed(offset) + ' מתוך ' + elapsed(selected.clip.duration));
    element('.recording-elapsed').textContent = elapsed(offset);
  }

  function select(clip, at, { explicit, path, owner }) {
    if (pinned && !explicit) return;
    pinned = explicit;
    selected = clip && { clip, path, owner, at: explicit ? at : clip.start };
    strip.hidden = !selected;
    resume.hidden = true;
    scrubbing = false;
    if (!selected) return;
    progress.max = String(clip.duration);
    time.dateTime = new Date(clip.start * 1000).toISOString();
    time.textContent = stamp.format(clip.start * 1000);
    element('.recording-total').textContent = elapsed(clip.duration);
    renderOffset(at - clip.start);
  }

  async function prepare(snapshot, allowRead) {
    const controller = new AbortController();
    const cachedOnly = !allowRead && reading();
    const transfer = request = { controller, cachedOnly, revision };
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout((snapshot.clip.duration + 390) * 1000)]);
    const url = new URL(snapshot.path, location.href);
    url.searchParams.set('download', '1');
    url.searchParams.set('duration', String(snapshot.clip.duration));
    if (cachedOnly) url.searchParams.set('cached', '1');
    const restore = allowRead ? suspend() : undefined;
    label('ביטול הורדה');
    status.textContent = 'מכין קטע מ־' + stamp.format(snapshot.clip.start * 1000) + '…';
    async function run(replace) {
      signal.throwIfAborted();
      if (!cachedOnly) {
        const owner = await snapshot.owner(replace);
        signal.throwIfAborted();
        if (owner) url.searchParams.set('view', owner);
      }
      const response = await checked(fetch(url, { method: 'POST', headers: { 'X-Camera-Action': 'download' }, signal }));
      let unparsed = '';
      for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
        signal.throwIfAborted();
        unparsed += part;
        const lines = unparsed.split('\n');
        unparsed = lines.pop();
        for (const line of lines) {
          const update = JSON.parse(line);
          if (update.ready) return;
          if (update.error) throw Object.assign(new Error(cameraErrors[update.error] ?? cameraErrors.clipIncomplete), { code: update.error });
          if (update.phase === 'waiting') status.textContent = 'ממתין לגישה לכרטיס הזיכרון…';
          if (update.phase === 'reading') status.textContent = 'קורא מהכרטיס · ' + mb.format(update.bytes / 1048576) + ' MiB';
          if (update.phase === 'verifying') status.textContent = 'מאמת את הקובץ…';
        }
      }
      throw new Error(cameraErrors.clipIncomplete);
    }
    try {
      try { await run(false); }
      catch (error) {
        if (error.code !== 'sessionExpired' || cachedOnly || signal.aborted) throw error;
        await run(true);
      }
      signal.throwIfAborted();
      url.searchParams.delete('view');
      url.searchParams.delete('cached');
      const link = document.createElement('a');
      link.href = url;
      link.download = '';
      link.click();
      status.textContent = 'הקובץ אומת ונשלח להורדה.';
    } catch (error) {
      if (request !== transfer) return;
      if (error.code === 'exportNeedsReader') {
        if (transfer.revision === revision) {
          pending = snapshot;
          confirm.hidden = false;
          status.textContent = '';
        } else status.textContent = 'הקטע הקודם אינו זמין במטמון.';
      } else status.textContent = controller.signal.aborted ? 'הכנת ההורדה בוטלה.'
        : error.name === 'TimeoutError' ? cameraErrors.timedOut : error.message;
    } finally {
      if (request === transfer) {
        request = undefined;
        label('הורדת קטע');
        restore?.();
      }
    }
  }

  function clearConfirmation() {
    pending = undefined;
    confirm.hidden = true;
  }
  download.addEventListener('click', () => {
    if (request) request.controller.abort();
    else if (selected && !pending) void prepare(selected, false);
  });
  element('.archive-export-prepare').addEventListener('click', () => {
    const snapshot = pending;
    clearConfirmation();
    if (snapshot) void prepare(snapshot, true);
  });
  element('.archive-export-cancel').addEventListener('click', clearConfirmation);
  element('.archive-clip-play').addEventListener('click', () => {
    if (selected) play(selected.clip, selected.at);
  });
  progress.addEventListener('input', () => { scrubbing = true; renderOffset(Number(progress.value)); });
  progress.addEventListener('change', () => {
    scrubbing = false;
    if (selected) play(selected.clip, selected.clip.start + Math.min(Number(progress.value), selected.clip.duration - 0.15));
  });
  progress.addEventListener('blur', () => { scrubbing = false; });
  resume.addEventListener('click', continuePlayback);

  return {
    select,
    get clip() { return selected?.clip; },
    navigate() {
      revision++;
      pinned = false;
      clearConfirmation();
      if (request && !request.cachedOnly) {
        request.controller.abort();
        request = undefined;
        label('הורדת קטע');
        status.textContent = 'הכנת ההורדה בוטלה בעקבות שינוי הבחירה.';
      }
    },
    position(at, clip) {
      resume.hidden = !clip;
      if (selected && !scrubbing && at >= selected.clip.start && at <= selected.clip.start + selected.clip.duration) {
        renderOffset(at - selected.clip.start);
      }
    },
    reset() {
      request?.controller.abort();
      selected = request = undefined;
      clearConfirmation();
      pinned = scrubbing = false;
      label('הורדת קטע');
      status.textContent = '';
      strip.hidden = true;
    },
  };
}
