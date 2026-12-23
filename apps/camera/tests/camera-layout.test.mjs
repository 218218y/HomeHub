import assert from 'node:assert/strict';
import test from 'node:test';
import { planCameraGrid } from '../public/camera-layout.js';

const large = 'large',
  small = 'regular',
  heading = 'heading';
const at = (row, column, span = 1) => ({ row, column, span });
const track = 'var(--camera-row-height)';

test('the next two regular cameras fill both cells beside an enlarged camera', () => {
  assert.deepEqual(planCameraGrid([large, small, small, small], 3), {
    rows: [track, track, track],
    placements: [at(1, 1, 2), at(1, 3), at(2, 3), at(3, 1)],
  });
});

test('two enlarged cameras backfill all four side cells in their original small-camera order', () => {
  const items = [large, large, small, small, small, small];
  assert.deepEqual(planCameraGrid(items, 3), {
    rows: Array(4).fill(track),
    placements: [at(1, 1, 2), at(3, 2, 2), at(1, 3), at(2, 3), at(3, 1), at(4, 1)],
  });
  assert.deepEqual(planCameraGrid(items, 4), {
    rows: Array(3).fill(track),
    placements: [at(1, 1, 2), at(1, 3, 2), at(3, 1), at(3, 2), at(3, 3), at(3, 4)],
  });
});

test('a large tile can follow regular tiles, and a reordered list is packed anew', () => {
  assert.deepEqual(planCameraGrid([small, large, small, small], 3).placements, [
    at(1, 1),
    at(1, 2, 2),
    at(2, 1),
    at(3, 1),
  ]);
  assert.deepEqual(planCameraGrid([small, small, large, small], 3).placements, [
    at(1, 1),
    at(2, 1),
    at(1, 2, 2),
    at(3, 1),
  ]);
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
  assert.deepEqual(planCameraGrid(items, 2).placements, [at(1, 1, 2), at(5, 1), at(3, 1, 2), at(5, 2)]);
  assert.deepEqual(items, [large, small, large, small]);
  assert.deepEqual(planCameraGrid([], 3), { rows: [], placements: [] });
  assert.throws(() => planCameraGrid(items, 0), RangeError);
});

test('enlarging a trailing-edge regular tile keeps its row, growing inward', () => {
  assert.deepEqual(planCameraGrid([small, small, large, small], 3).placements[2], at(1, 2, 2));
  assert.deepEqual(planCameraGrid([small, large], 2).placements[1], at(1, 1, 2));
  assert.deepEqual(planCameraGrid([small, small, small, large], 4).placements[3], at(1, 3, 2));
});

test('saved enlargement order preserves earlier enlarged positions, even when growing an earlier camera', () => {
  const initial = [small, small, small, large, small, small];
  const before = planCameraGrid(initial, 4, [3]);
  const next = [...initial];
  next[0] = large;
  const after = planCameraGrid(next, 4, [3, 0]);
  assert.deepEqual(after.placements[3], before.placements[3]);
  assert.deepEqual(after.placements[0], at(1, 1, 2));
  assert.deepEqual(planCameraGrid(next, 4, [3, 0]), after, 'saved priority replays deterministically');
});

test('all 1,024 mixed layouts pack regular tiles into the first available cells without overlap', () => {
  for (let columns = 1; columns <= 4; columns++) {
    for (let mask = 0; mask < 256; mask++) {
      const items = Array.from({ length: 8 }, (_, index) => (mask & (1 << index) ? large : small));
      const { rows, placements } = planCameraGrid(items, columns);
      const used = new Set();
      const occupy = ({ row, column, span }) => {
        assert.ok(column + span - 1 <= columns && row + span - 1 <= rows.length);
        for (let y = row; y < row + span; y++)
          for (let x = column; x < column + span; x++) {
            const key = `${y}:${x}`;
            assert.ok(!used.has(key), 'overlapping tiles');
            used.add(key);
          }
      };
      placements.filter(p => p.span === 2).forEach(occupy);
      for (const p of placements.filter(p => p.span === 1)) {
        for (let y = 1; y <= p.row; y++)
          for (let x = 1; x <= columns; x++) {
            if (y < p.row || x < p.column) assert.ok(used.has(`${y}:${x}`), 'earlier usable cell was skipped');
          }
        occupy(p);
      }
      for (let y = 1; y <= rows.length; y++)
        assert.ok(Array.from({ length: columns }, (_, x) => used.has(`${y}:${x + 1}`)).some(Boolean));
    }
  }
});

test('every additional enlargement keeps existing large rectangles and chooses the closest feasible row', () => {
  for (let columns = 2; columns <= 4; columns++)
    for (let mask = 0; mask < 64; mask++) {
      const items = Array.from({ length: 6 }, (_, index) => (mask & (1 << index) ? large : small));
      const priority = [...items.keys()].reverse().filter(i => items[i] === large);
      const before = planCameraGrid(items, columns, priority);
      const reserved = before.placements.filter(p => p.span === 2);
      for (let i = 0; i < items.length; i++) {
        if (items[i] !== small) continue;
        const next = [...items];
        next[i] = large;
        const after = planCameraGrid(next, columns, [...priority, i]);
        priority.forEach(j => assert.deepEqual(after.placements[j], before.placements[j]));
        const anchor = before.placements[i],
          chosen = after.placements[i];
        const fits = (row, column) =>
          reserved.every(p => row + 2 <= p.row || p.row + 2 <= row || column + 2 <= p.column || p.column + 2 <= column);
        for (let row = 1; row <= before.rows.length + 2; row++)
          for (let column = 1; column < columns; column++) {
            if (fits(row, column)) {
              assert.ok(Math.abs(chosen.row - anchor.row) <= Math.abs(row - anchor.row));
              if (chosen.row === row)
                assert.ok(Math.abs(chosen.column - anchor.column) <= Math.abs(column - anchor.column));
            }
          }
      }
    }
});
