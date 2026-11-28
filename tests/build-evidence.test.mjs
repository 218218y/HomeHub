import assert from 'node:assert/strict';
import test from 'node:test';
import { validateTestReport } from '../platform/build-evidence.mjs';

function setupReport() {
  return { format: 2, tool: 'node:test', version: process.version, success: true, durationMs: 1.5,
    counts: { tests: 1, passed: 1, failed: 0, cancelled: 0, skipped: 0, todo: 0 },
    passed: [['tests/setup.test.mjs', 'self-contained installer, local ZIP update, matching-build repair and offline uninstall']] };
}

test('release test evidence rejects skipped required tests, incorrect counts and a different Node version', () => {
  const report = setupReport();
  validateTestReport(report, 'setup');
  assert.throws(() => validateTestReport({ ...report, counts: { ...report.counts, tests: 29, skipped: 28 } }, 'setup'), /skipped/);
  assert.throws(() => validateTestReport({ ...report, counts: { ...report.counts, tests: 29 } }, 'setup'), /results/);
  assert.throws(() => validateTestReport({ ...report, version: 'v22.0.0' }, 'setup'), /results/);
  assert.throws(() => validateTestReport({ ...report, counts: { ...report.counts, todo: 1 } }, 'setup'), /results/);
});

test('release test evidence requires the suite identity, not just a matching total', () => {
  const report = setupReport();
  assert.throws(() => validateTestReport({ ...report, passed: [['tests/setup.test.mjs', 'another test']] }, 'setup'), /Required setup test/);
  assert.throws(() => validateTestReport(report, 'lifecycle'), /Required lifecycle test/);
  assert.throws(() => validateTestReport({ ...report, passed: [['../tests/setup.test.mjs', report.passed[0][1]]] }, 'setup'), /Invalid Node test identity/);
  assert.throws(() => validateTestReport({ ...report, passed: [...report.passed, ...report.passed],
    counts: { ...report.counts, tests: 2, passed: 2 } }, 'setup'), /Duplicate Node test identity/);
});
