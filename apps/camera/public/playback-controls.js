// A single inactivity policy for controls drawn over live and archived pictures.
export const playbackControlsDelay = 2500;

export function bindPlaybackActivity(root, { className = 'playback-active', signal } = {}) {
  let timer, lastX, lastY;
  const hide = () => {
    clearTimeout(timer);
    root.classList.remove(className);
  };
  const reveal = () => {
    clearTimeout(timer);
    root.classList.add(className);
    timer = setTimeout(hide, playbackControlsDelay);
  };
  const listen = (type, handler, options = {}) => root.addEventListener(type, handler, { ...options, signal });
  listen('pointerenter', event => {
    lastX = event.clientX; lastY = event.clientY;
    reveal();
  });
  listen('pointermove', event => {
    if (event.clientX === lastX && event.clientY === lastY) return;
    lastX = event.clientX; lastY = event.clientY;
    reveal();
  });
  listen('pointerleave', event => {
    lastX = lastY = undefined;
    if (event.pointerType !== 'touch') hide();
  });
  for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'focusin', 'keydown', 'wheel'])
    listen(type, reveal, type === 'wheel' ? { passive: true } : {});
  // An open popover is kept visible by CSS. Give the user a fresh interval
  // when it closes, even if the pointer did not move during the selection.
  listen('toggle', event => {
    if (event.target.matches('[popover]') && event.newState === 'closed') reveal();
  }, { capture: true });
  signal?.addEventListener('abort', hide, { once: true });
  return { reveal, hide };
}

const compactLabels = { auto: 'Auto', low: 'Low', high: 'High' };

// Selection, last transmitted profile and decoded dimensions are distinct.
// Quality commands must not restart the stream.
export function bindLiveQuality(panel, { initial, change, signal }) {
  const trigger = panel.querySelector('.tile-quality-choice');
  const menu = panel.querySelector('.tile-quality-menu');
  const options = [...menu.querySelectorAll('button[value]')];
  const resolution = menu.querySelector('.tile-quality-resolution');
  const connection = menu.querySelector('.tile-quality-connection');
  const fallback = panel.querySelector('.tile-resolution');
  const highLabel = menu.querySelector('[value="high"] .quality-label');
  let value = Object.hasOwn(compactLabels, initial) ? initial : 'auto';
  let tracking;
  menu.id = 'camera-quality-' + crypto.randomUUID();
  trigger.setAttribute('popovertarget', menu.id);
  trigger.setAttribute('aria-controls', menu.id);

  function setText(node, text) { if (node.textContent !== text) node.textContent = text; }
  function attribute(node, name, text) { if (node.getAttribute(name) !== text) node.setAttribute(name, text); }
  function selected() {
    setText(trigger, compactLabels[value]);
    const label = options.find(option => option.value === value).querySelector('.quality-label').textContent;
    attribute(trigger, 'aria-label', 'איכות וידאו: ' + label);
    for (const option of options) attribute(option, 'aria-pressed', String(option.value === value));
  }
  function position() {
    if (!menu.matches(':popover-open')) return;
    const anchor = trigger.getBoundingClientRect();
    const { width, height } = menu.getBoundingClientRect();
    const below = anchor.bottom + 6;
    const above = anchor.top - height - 6;
    const top = below + height <= innerHeight - 8 || above < 8 ? below : above;
    menu.style.left = Math.max(8, Math.min(anchor.right - width, innerWidth - width - 8)) + 'px';
    menu.style.top = Math.max(8, Math.min(top, innerHeight - height - 8)) + 'px';
  }
  function stopTracking() { tracking?.abort(); tracking = undefined; }
  function close() {
    if (menu.matches(':popover-open')) menu.hidePopover();
    stopTracking();
  }
  menu.addEventListener('beforetoggle', event => {
    menu.style.visibility = event.newState === 'open' ? 'hidden' : '';
    if (event.newState === 'closed') stopTracking();
  }, { signal });
  menu.addEventListener('toggle', event => {
    const open = event.newState === 'open' && menu.matches(':popover-open');
    trigger.setAttribute('aria-expanded', String(open));
    if (!open) return;
    stopTracking();
    tracking = new AbortController();
    const observer = new ResizeObserver(position);
    observer.observe(panel);
    observer.observe(menu);
    tracking.signal.addEventListener('abort', () => observer.disconnect(), { once: true });
    window.addEventListener('resize', position, { signal: tracking.signal });
    window.addEventListener('scroll', position, { capture: true, passive: true, signal: tracking.signal });
    position();
    menu.style.visibility = '';
    options.find(option => option.value === value).focus({ preventScroll: true });
  }, { signal });
  for (const option of options) option.addEventListener('click', () => {
    value = option.value;
    selected();
    close();
    trigger.focus({ preventScroll: true });
    change(value);
  }, { signal });
  signal?.addEventListener('abort', close, { once: true });
  selected();
  return {
    get value() { return value; },
    close,
    setValue(next) {
      if (!Object.hasOwn(compactLabels, next) || next === value) return;
      value = next;
      selected();
    },
    render({ dimensions = '', available, original, requested, pending, applying, failed }) {
      setText(highLabel, original ? 'איכות מקורית' : 'איכות גבוהה');
      selected();
      const current = requested === 'low' ? 'חסכונית' : requested === 'high' ? highLabel.textContent : '';
      setText(connection, applying ? 'שולח שינוי איכות למצלמה…' : failed ? 'השינוי לא אושר. ניתן לבחור שוב; השידור נשאר פתוח' : pending ? 'ממתין להחלת הבחירה' : current ? 'התבקשה בחיבור הנוכחי: ' + current : 'הבחירה תוחל בחיבור הבא');
      setText(resolution, dimensions);
      resolution.parentElement.hidden = !dimensions;
      setText(fallback, dimensions);
      if (!available) close();
      trigger.hidden = !available;
      fallback.hidden = available || !dimensions;
      panel.hidden = !available && !dimensions;
    },
  };
}
