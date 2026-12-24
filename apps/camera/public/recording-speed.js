// The menu of viewing speeds beside the picture.

/** @param {HTMLElement} controls @param {() => void} change @param {AbortSignal} signal */
export function playbackSpeed(controls, change, signal) {
  const trigger = /** @type {HTMLButtonElement} */ (controls.querySelector('.recording-speed'));
  const menu = /** @type {HTMLElement} */ (controls.querySelector('.recording-speed-menu'));
  const options = [...menu.querySelectorAll('button')];
  menu.id = 'recording-speed-' + crypto.randomUUID();
  trigger.setAttribute('popovertarget', menu.id);
  trigger.setAttribute('aria-controls', menu.id);
  let value = 1;

  /** @param {number | string} rate */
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

  menu.addEventListener(
    'beforetoggle',
    event => {
      menu.style.visibility = event.newState === 'open' ? 'hidden' : '';
    },
    { signal },
  );
  menu.addEventListener(
    'toggle',
    event => {
      if (event.newState !== 'open') return;
      position();
      menu.style.visibility = '';
      /** @type {HTMLElement | null} */
      const pressed = menu.querySelector('[aria-pressed="true"]:enabled');
      pressed?.focus({ preventScroll: true });
    },
    { signal },
  );
  window.addEventListener('resize', position, { signal });
  window.addEventListener('scroll', position, { capture: true, passive: true, signal });
  const layout = new ResizeObserver(position);
  layout.observe(controls);
  signal.addEventListener('abort', () => layout.disconnect(), { once: true });
  for (const option of options)
    option.addEventListener(
      'click',
      () => {
        close();
        trigger.focus({ preventScroll: true });
        if (Number(option.value) === value) return;
        update(option.value);
        change();
      },
      { signal },
    );
  update(value);
  return {
    /** @returns {number} */
    get value() {
      return value;
    },
    /** @param {number | string} rate */
    set value(rate) {
      update(rate);
    },
    /** @param {boolean} allowed */
    allowFast(allowed) {
      for (const option of options) option.disabled = !allowed && Number(option.value) > 1;
    },
    close,
  };
}
