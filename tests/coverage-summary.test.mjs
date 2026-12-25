import assert from 'node:assert/strict';
import test from 'node:test';
import { readReport, shortfall, summarize } from '../scripts/coverage-summary.mts';

test('coverage merges repeated files, resolves their paths and names files that no test loads', () => {
  const first = ['SF:control.py', 'DA:1,1', 'DA:2,0', 'end_of_record'];
  const second = ['SF:./control.py', 'DA:2,3', 'DA:3,0', 'end_of_record'];
  const report = readReport([...first, ...second].join('\r\n'), 'apps/lighting');
  assert.deepEqual([...report.keys()], ['apps/lighting/control.py']);
  assert.deepEqual(summarize(report, ['apps/lighting/control.py', 'apps/lighting/lan.py']), {
    covered: 2,
    total: 3,
    unloaded: ['apps/lighting/lan.py'],
  });
});

test('an area whose tests run less of it than the least is named', () => {
  assert.equal(shortfall('platform', 85, 85), null);
  assert.equal(shortfall('platform', 84.94, 85), 'platform: tests run 84.9% of the lines, and the least is 85%');
});
