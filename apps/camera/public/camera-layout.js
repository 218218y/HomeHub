const track = 'var(--camera-row-height)';

/** @typedef {{row: number, column: number, span: number}} Placement */

// Build a room by replaying enlargements in their saved priority order. Each
// enlargement starts from the actual 1×1 slot the camera occupied immediately
// before it grew. Earlier enlargements stay reserved; regular cameras reflow
// in their original order into every available slot.
/** @param {(string | undefined)[]} items @param {number} columns @param {number[]} priority */
function packRoom(items, columns, priority) {
  /** @type {Map<number, Placement>} */
  const reserved = new Map();
  function pack() {
    /** @type {boolean[][]} */
    const occupied = [];
    /** @param {number} row @param {number} column @param {number} span */
    function fits(row, column, span) {
      if (column < 0 || column + span > columns) return false;
      for (let y = row; y < row + span; y++) {
        if (occupied[y]?.slice(column, column + span).some(Boolean)) return false;
      }
      return true;
    }
    /** @param {Placement} position */
    function occupy({ row, column, span }) {
      for (let y = row; y < row + span; y++) {
        const cells = (occupied[y] ??= Array(columns).fill(false));
        cells.fill(true, column, column + span);
      }
    }
    for (const position of reserved.values()) occupy(position);
    let cell = 0;
    const placements = items.map((_, index) => {
      const held = reserved.get(index);
      if (held) return held;
      while (!fits(Math.floor(cell / columns), cell % columns, 1)) cell++;
      const position = { row: Math.floor(cell / columns), column: cell++ % columns, span: 1 };
      occupy(position);
      return position;
    });
    return { placements, height: occupied.length };
  }
  /** @param {number} row @param {number} column */
  function fitsReserved(row, column) {
    return [...reserved.values()].every(
      other => row + 2 <= other.row || other.row + 2 <= row || column + 2 <= other.column || other.column + 2 <= column,
    );
  }
  let result = pack();
  if (columns > 1)
    for (const index of priority) {
      if (items[index] !== 'large' || reserved.has(index)) continue;
      const anchor = result.placements[index];
      if (!anchor) continue;
      // Prefer the current row, then the closest logical column. At a trailing
      // edge grow inward rather than jumping to the next row. Only an existing
      // large rectangle can force a move to a different row.
      const candidates = Array.from({ length: columns - 1 }, (_, column) => column).sort(
        (a, b) => Math.abs(a - anchor.column) - Math.abs(b - anchor.column) || a - b,
      );
      /** @type {Placement | undefined} */
      let position;
      for (let distance = 0; !position; distance++) {
        const rows = distance === 0 ? [anchor.row] : [anchor.row + distance, anchor.row - distance];
        for (const row of rows) {
          if (row < 0) continue;
          const column = candidates.find(column => fitsReserved(row, column));
          if (column !== undefined) {
            position = { row, column, span: 2 };
            break;
          }
        }
      }
      reserved.set(index, position);
      result = pack();
    }
  return result;
}

// Priority consists of item indices in enlargement order, not playback state.
// Room headings form hard barriers. Missing priority entries fall back to the
// saved camera order, including layouts created before this version.
/** @param {(string | undefined)[]} items @param {number} columns @param {number[]} [enlargementOrder] */
export function planCameraGrid(items, columns, enlargementOrder = []) {
  if (!Number.isInteger(columns) || columns < 1 || columns > 4) throw new RangeError('Invalid camera column count');
  /** @type {string[]} */
  const rows = [];
  /** @type {Placement[]} */
  const placements = [];
  const priority = [...new Set([...enlargementOrder, ...items.keys()])];
  for (let start = 0; start < items.length;) {
    if (items[start] === 'heading') {
      rows.push('auto');
      placements.push({ row: rows.length, column: 1, span: columns });
      start++;
      continue;
    }
    let end = items.indexOf('heading', start);
    if (end === -1) end = items.length;
    const offset = rows.length;
    const room = packRoom(
      items.slice(start, end),
      columns,
      priority.filter(index => index >= start && index < end).map(index => index - start),
    );
    for (let row = 0; row < room.height; row++) rows.push(track);
    for (const { row, column, span } of room.placements)
      placements.push({ row: offset + row + 1, column: column + 1, span });
    start = end;
  }
  return { rows, placements };
}

// Keep positioning separate from player state: no moving/recreating DOM nodes
// when a tile changes size or the viewport crosses a column breakpoint.
/** @param {HTMLElement} grid @param {() => HTMLElement[]} [enlargementOrder] */
export function bindCameraLayout(grid, enlargementOrder = () => []) {
  /** @type {ReturnType<typeof metrics> | undefined} */
  let previousMetrics;
  function metrics() {
    const style = getComputedStyle(grid);
    return {
      columns: Number(style.getPropertyValue('--columns')),
      width: grid.getBoundingClientRect().width,
      gap: Number.parseFloat(style.columnGap),
    };
  }
  function update(measurement = metrics()) {
    const { columns, width, gap } = measurement;
    if (!Number.isInteger(columns) || columns < 1 || columns > 4 || !Number.isFinite(gap) || width <= 0) return;
    previousMetrics = measurement;
    const children = /** @type {HTMLElement[]} */ ([...grid.children]).filter(child => !child.hidden);
    const { rows, placements } = planCameraGrid(
      children.map(child => (child.classList.contains('camera-room-heading') ? 'heading' : child.dataset.size)),
      columns,
      enlargementOrder()
        .map(card => children.indexOf(card))
        .filter(index => index >= 0),
    );
    // Regular cards retain their 16:9 picture plus their two 1px borders.
    const cellWidth = (width - (columns - 1) * gap) / columns;
    grid.style.setProperty('--camera-row-height', `${2 + (Math.max(0, cellWidth - 2) * 9) / 16}px`);
    grid.style.setProperty('--camera-rows', rows.join(' ') || 'none');
    children.forEach((child, index) => {
      const placement = placements[index];
      if (!placement) return;
      child.style.setProperty('--camera-row', String(placement.row));
      child.style.setProperty('--camera-column', String(placement.column));
      child.style.setProperty('--camera-span', String(placement.span));
    });
    grid.setAttribute('data-packed', '');
  }
  function resized() {
    const next = metrics();
    const last = previousMetrics;
    if (!last || next.columns !== last.columns || next.width !== last.width || next.gap !== last.gap) update(next);
  }
  const observer = new ResizeObserver(resized);
  observer.observe(grid);
  // CSS viewport breakpoints may change the effective column count even if
  // the grid's width is unchanged (for example in a constrained container).
  window.addEventListener('resize', resized);
  return { update };
}
