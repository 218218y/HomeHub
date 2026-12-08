// Pack each room independently, in saved priority order, into uniform grid slots.
// A regular tile consumes 1×1; a large tile consumes 2×2 when space permits.
// Scan from the start for every tile so later small tiles fill earlier holes.
export function planCameraGrid(items, columns) {
  if (!Number.isInteger(columns) || columns < 1 || columns > 4) throw new RangeError('Invalid camera column count');
  const rows = [];
  const placements = [];
  let occupied = [], offset = 0;
  for (const item of items) {
    if (item === 'heading') {
      offset = rows.length;
      rows.push('auto');
      placements.push({ row: offset + 1, column: 1, span: columns });
      offset++;
      occupied = [];
      continue;
    }
    const span = item === 'large' && columns > 1 ? 2 : 1;
    let row = 0, column = 0;
    search: for (;; row++) {
      searchColumn: for (column = 0; column <= columns - span; column++) {
        for (let y = row; y < row + span; y++) {
          if (occupied[y]?.slice(column, column + span).some(Boolean)) continue searchColumn;
        }
        break search;
      }
    }
    for (let y = row; y < row + span; y++) {
      if (!occupied[y]) {
        occupied[y] = Array(columns).fill(false);
        rows.push('var(--camera-row-height)');
      }
      occupied[y].fill(true, column, column + span);
    }
    placements.push({ row: offset + row + 1, column: column + 1, span });
  }
  return { rows, placements };
}

// Keep positioning separate from player state: no moving/recreating DOM nodes
// when a tile changes size or the viewport crosses a column breakpoint.
export function bindCameraLayout(grid) {
  let previousMetrics;
  function metrics() {
    const style = getComputedStyle(grid);
    return { columns: Number(style.getPropertyValue('--columns')), width: grid.getBoundingClientRect().width,
      gap: Number.parseFloat(style.columnGap) };
  }
  function update(measurement = metrics()) {
    const { columns, width, gap } = measurement;
    if (!Number.isInteger(columns) || columns < 1 || columns > 4 || !Number.isFinite(gap) || width <= 0) return;
    previousMetrics = measurement;
    const children = [...grid.children];
    const { rows, placements } = planCameraGrid(children.map(child =>
      child.classList.contains('camera-room-heading') ? 'heading' : child.dataset.size), columns);
    // Regular cards retain their 16:9 picture plus their two 1px borders.
    const cellWidth = (width - (columns - 1) * gap) / columns;
    grid.style.setProperty('--camera-row-height', `${2 + Math.max(0, cellWidth - 2) * 9 / 16}px`);
    grid.style.setProperty('--camera-rows', rows.join(' ') || 'none');
    children.forEach((child, index) => {
      const { row, column, span } = placements[index];
      child.style.setProperty('--camera-row', row);
      child.style.setProperty('--camera-column', column);
      child.style.setProperty('--camera-span', span);
    });
    grid.setAttribute('data-packed', '');
  }
  function resized() {
    const next = metrics();
    if (!previousMetrics || Object.keys(next).some(key => next[key] !== previousMetrics[key])) update(next);
  }
  const observer = new ResizeObserver(resized);
  observer.observe(grid);
  // CSS viewport breakpoints may change the effective column count even if
  // the grid's width is unchanged (for example in a constrained container).
  window.addEventListener('resize', resized);
  return { update };
}
