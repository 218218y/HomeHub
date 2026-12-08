import assert from 'node:assert/strict';
import test from 'node:test';
import { planCameraGrid } from '../public/camera-layout.js';

const large = 'large', small = 'regular', heading = 'heading';
const at = (row, column, span = 1) => ({ row, column, span });
const track = 'var(--camera-row-height)';

test('the next two regular cameras fill both cells beside an enlarged camera', () => {
  assert.deepEqual(planCameraGrid([large, small, small, small], 3), {
    rows: [track, track, track], placements: [at(1, 1, 2), at(1, 3), at(2, 3), at(3, 1)],
  });
});

test('two enlarged cameras backfill all four side cells in their original small-camera order', () => {
  const items = [large, large, small, small, small, small];
  assert.deepEqual(planCameraGrid(items, 3), {
    rows: Array(4).fill(track), placements: [at(1, 1, 2), at(3, 1, 2), at(1, 3), at(2, 3), at(3, 3), at(4, 3)],
  });
  assert.deepEqual(planCameraGrid(items, 4), {
    rows: Array(3).fill(track), placements: [at(1, 1, 2), at(1, 3, 2), at(3, 1), at(3, 2), at(3, 3), at(3, 4)],
  });
});

test('a large tile can follow regular tiles, and a reordered list is packed anew', () => {
  assert.deepEqual(planCameraGrid([small, large, small, small], 3).placements,
    [at(1, 1), at(1, 2, 2), at(2, 1), at(3, 1)]);
  assert.deepEqual(planCameraGrid([small, small, large, small], 3).placements,
    [at(1, 1), at(1, 2), at(2, 1, 2), at(1, 3)]);
});

test('room headings are full-width barriers and do not allow backfill from the next room', () => {
  assert.deepEqual(planCameraGrid([heading, large, small, heading, small, large, small], 3), {
    rows: ['auto', track, track, 'auto', track, track],
    placements: [at(1, 1, 3), at(2, 1, 2), at(2, 3), at(4, 1, 3), at(5, 1), at(5, 2, 2), at(6, 1)],
  });
});

test('single-column mode ignores enlargement without changing preferences; returning to 2 columns restores it', () => {
  const items = [large, small, large, small];
  assert.deepEqual(planCameraGrid(items, 1).placements, [at(1, 1), at(2, 1), at(3, 1), at(4, 1)]);
  assert.deepEqual(planCameraGrid(items, 2).placements, [at(1, 1, 2), at(3, 1), at(4, 1, 2), at(3, 2)]);
  assert.deepEqual(items, [large, small, large, small]);
  assert.deepEqual(planCameraGrid([], 3), { rows: [], placements: [] });
  assert.throws(() => planCameraGrid(items, 0), RangeError);
});

test('all mixed layouts up to eight cameras fit without overlap or a skipped usable cell', () => {
  for (let columns = 1; columns <= 4; columns++) {
    for (let mask = 0; mask < 256; mask++) {
      const items = Array.from({ length: 8 }, (_, index) => mask & (1 << index) ? large : small);
      const { rows, placements } = planCameraGrid(items, columns);
      const used = new Set();
      for (const { row, column, span } of placements) {
        const fits = (y, x) => {
          for (let r = y; r < y + span; r++) for (let c = x; c < x + span; c++) {
            if (used.has(`${r}:${c}`)) return false;
          }
          return true;
        };
        assert.ok(column + span - 1 <= columns && row + span - 1 <= rows.length);
        assert.ok(fits(row, column));
        for (let y = 1; y <= row; y++) for (let x = 1; x <= columns - span + 1; x++) {
          if (y < row || x < column) assert.equal(fits(y, x), false, 'earlier usable cell was skipped');
        }
        for (let y = row; y < row + span; y++) for (let x = column; x < column + span; x++) used.add(`${y}:${x}`);
      }
    }
  }
});
