const zone = 'Asia/Jerusalem';
const clock = new Intl.DateTimeFormat('en-GB', { timeZone: zone, year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const dayTitle = new Intl.DateTimeFormat('he-IL', { timeZone: 'UTC', dateStyle: 'full' });

export function localParts(seconds) {
  const parts = Object.fromEntries(clock.formatToParts(new Date(seconds * 1000)).map(part => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}:${parts.second}` };
}

export function localInstants(day, clockTime) {
  const wanted = clockTime.length === 5 ? clockTime + ':00' : clockTime;
  const wall = Date.parse(day + 'T' + wanted + 'Z');
  if (!Number.isFinite(wall)) return [];
  const candidates = [-86400000, 0, 86400000].map(delta => {
    const sample = wall + delta;
    const local = localParts(sample / 1000);
    return (wall + sample - Date.parse(local.date + 'T' + local.time + 'Z')) / 1000;
  }).sort((a, b) => a - b);
  return [...new Set(candidates)].filter(candidate => {
    const local = localParts(candidate);
    return local.date === day && local.time === wanted;
  });
}

export function localSeconds(day, clockTime) {
  return localInstants(day, clockTime)[0];
}

function dayBounds(day) {
  const next = new Date(Date.parse(day + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
  return [localSeconds(day, '00:00:00'), localSeconds(next, '00:00:00')];
}

function merged(clips) {
  const spans = [];
  for (const clip of clips) {
    const end = clip.start + clip.duration;
    const last = spans.at(-1);
    if (last && clip.start - last.end <= 1) last.end = Math.max(last.end, end);
    else spans.push({ start: clip.start, end });
  }
  return spans;
}

export function coveringClip(clips, at) {
  return clips.findLast(clip => clip.start <= at && at < clip.start + clip.duration);
}

export function adjacentClip(clips, end) {
  return clips.find(clip => Math.abs(clip.start - end) <= 1 && clip.start + clip.duration > end + 1);
}

export function archiveTimeline(container, { onSeek, onDate }) {
  container.innerHTML = `
    <div class="day-rail-header">
      <div class="day-rail-dates" role="group" aria-label="ימי הקלטה"></div>
      <div class="day-rail-zoom" role="group" aria-label="טווח הצגת ציר הזמן">
        <button type="button" data-scale="out" class="icon-button" aria-label="הצג טווח שעות רחב יותר">−</button>
        <button type="button" data-scale="in" class="icon-button" aria-label="הצג טווח שעות מצומצם יותר">+</button>
      </div>
    </div>
    <div class="day-rail-row" dir="ltr">
      <button type="button" data-shift="-1" class="icon-button" aria-label="הצג שעות מוקדמות יותר">‹</button>
      <div class="day-rail-track">
        <div class="day-rail-spans" aria-hidden="true"></div>
        <div class="day-rail-ticks" aria-hidden="true"></div>
        <input type="range" min="0" max="1" step="1" aria-label="שעה בציר ההקלטות">
      </div>
      <button type="button" data-shift="1" class="icon-button" aria-label="הצג שעות מאוחרות יותר">›</button>
    </div>
    <div class="day-rail-footer"><time class="day-rail-clock" dir="ltr"></time><span>שעון ישראל</span></div>`;
  const find = selector => container.querySelector(selector);
  const dates = find('.day-rail-dates');
  const spans = find('.day-rail-spans');
  const ticks = find('.day-rail-ticks');
  const range = find('input');
  const label = find('.day-rail-clock');
  const scales = [86400, 43200, 21600, 10800, 3600];
  let start, end, from, to, position, day;
  let scale = 0;
  let dragging = false;
  let coverage = [];
  let events = [];

  function width() { return scale === 0 ? end - start : scales[scale]; }

  function track(center) {
    const span = Math.min(width(), end - start);
    from = Math.round(Math.min(end - span, Math.max(start, center - span / 2)));
    to = from + span;
    range.min = String(from);
    range.max = String(to - 1);
    range.step = '1';
    find('[data-shift="-1"]').disabled = from <= start;
    find('[data-shift="1"]').disabled = to >= end;
    find('[data-scale="out"]').disabled = scale === 0;
    find('[data-scale="in"]').disabled = scale >= scales.length - 1;
    const widthPercent = time => (time - from) * 100 / (to - from) + '%';
    function segments(values, event) {
      return values.filter(value => value.start < to && value.end > from).map(value => {
        const segment = document.createElement('span');
        if (event) segment.className = 'day-rail-event';
        segment.style.left = widthPercent(Math.max(from, value.start));
        segment.style.right = 100 - Math.min(100, (value.end - from) * 100 / (to - from)) + '%';
        return segment;
      });
    }
    spans.replaceChildren(...segments(coverage, false), ...segments(events, true));
    const interval = [14400, 7200, 3600, 1800, 900][scale];
    const marks = [];
    for (let at = Math.ceil(from / interval) * interval; at < to - interval * 0.22; at += interval) {
      if (at - from < interval * 0.14) continue;
      const mark = document.createElement('span');
      mark.style.left = widthPercent(at);
      mark.textContent = localParts(at).time.slice(0, 5);
      marks.push(mark);
    }
    ticks.replaceChildren(...marks);
    place(position);
  }

  function place(value) {
    const clamped = Math.min(end - 1, Math.max(start, Math.floor(value)));
    range.value = String(clamped);
    range.toggleAttribute('data-offscreen', clamped < from || clamped >= to);
    const local = localParts(clamped);
    label.textContent = local.time;
    range.setAttribute('aria-valuetext', local.time);
  }

  range.addEventListener('pointerdown', () => { dragging = true; });
  for (const name of ['pointercancel', 'lostpointercapture', 'blur']) {
    range.addEventListener(name, () => { dragging = false; });
  }
  range.addEventListener('input', () => place(Number(range.value)));
  range.addEventListener('change', () => {
    dragging = false;
    position = Number(range.value);
    void onSeek(position);
  });
  range.addEventListener('keydown', event => {
    const delta = { ArrowRight: 15, ArrowLeft: -15, ArrowUp: 60, ArrowDown: -60 }[event.key];
    if (!delta) return;
    event.preventDefault();
    dragging = true;
    position = Math.min(to - 1, Math.max(from, Number(range.value) + delta));
    place(position);
  });
  range.addEventListener('keyup', event => {
    if (!['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    dragging = false;
    void onSeek(position);
  });
  for (const button of container.querySelectorAll('[data-scale]')) button.addEventListener('click', () => {
    scale += button.dataset.scale === 'in' ? 1 : -1;
    track(position >= from && position < to ? position : (from + to) / 2);
  });
  for (const button of container.querySelectorAll('[data-shift]')) button.addEventListener('click', () => {
    track((from + to) / 2 + Number(button.dataset.shift) * width() / 2);
  });

  return {
    hide() { container.hidden = true; dragging = false; },
    setDay({ date, days, clips }, at) {
      if (!date) return this.hide();
      day = date;
      [start, end] = dayBounds(day);
      if (!Number.isFinite(start) || !Number.isFinite(end)) return this.hide();
      position = Math.min(end - 1, Math.max(start, Math.floor(at ?? clips[0]?.start ?? start)));
      coverage = merged(clips);
      events = merged(clips.filter(clip => clip.event));
      dates.replaceChildren(...[...new Set([...(days ?? []), day])].sort().reverse().map(value => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = value.slice(8, 10) + '/' + value.slice(5, 7);
        button.title = dayTitle.format(new Date(value + 'T12:00:00Z'));
        button.setAttribute('aria-label', button.title);
        button.setAttribute('aria-pressed', String(value === day));
        button.addEventListener('click', () => {
          if (value !== day) void onDate(value, localParts(position).time);
        });
        return button;
      }));
      container.hidden = false;
      track(position);
      if (dates.scrollWidth > dates.clientWidth) {
        const selected = dates.querySelector('[aria-pressed="true"]');
        dates.scrollLeft += selected.getBoundingClientRect().left - dates.getBoundingClientRect().left - dates.clientWidth / 2;
      }
    },
    position(at) {
      if (container.hidden || dragging || at < start || at >= end) return;
      const old = position;
      position = Math.floor(at);
      if (old === position) return;
      if (old >= from && old < to && position >= to) track(position);
      else place(position);
    },
  };
}
