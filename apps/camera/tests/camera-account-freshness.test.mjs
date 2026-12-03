import assert from 'node:assert/strict';
import test from 'node:test';
import { nextXiaomiAccount } from '../camera-account-freshness.mjs';

test('each saved account becomes due independently and a rejected credential waits for sign-in', () => {
  const now = 1_800_000_000_000;
  const success = { id: '1'.repeat(64), state: 'complete', lastAttempt: now - 1000, retryAt: now + 800000 };
  const partial = { id: '2'.repeat(64), state: 'partial', lastAttempt: now - 50000, retryAt: now - 10 };
  const rejected = { id: '3'.repeat(64), state: 'authRequired', lastAttempt: now - 100000 };
  const untouched = { id: '4'.repeat(64) };
  assert.equal(nextXiaomiAccount([success, rejected, partial], now), partial.id);
  assert.equal(nextXiaomiAccount([success, rejected], now), null);
  assert.equal(nextXiaomiAccount([success, rejected, partial, untouched], now), untouched.id);
  assert.equal(nextXiaomiAccount([success, rejected, partial], now - 1_500_000), success.id);
});
