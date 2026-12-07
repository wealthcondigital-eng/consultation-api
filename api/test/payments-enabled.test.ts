import assert from 'node:assert/strict';
import { test } from 'node:test';

import { paymentsEnabledFromEnv } from '@/common/payments-enabled';

// An .env missing the line used to mean "payments off", which confirmed and
// announced a booking the moment its slot was held — before it was paid for.
test('payments are on when PAYMENTS_ENABLED is unset or empty', () => {
  assert.equal(paymentsEnabledFromEnv(undefined), true);
  assert.equal(paymentsEnabledFromEnv(''), true);
});

test('payments are on when PAYMENTS_ENABLED=true', () => {
  assert.equal(paymentsEnabledFromEnv('true'), true);
  assert.equal(paymentsEnabledFromEnv('TRUE'), true);
});

test('payments are off only when explicitly switched off', () => {
  for (const off of ['false', 'False', ' false ', '0', 'off', 'no']) {
    assert.equal(paymentsEnabledFromEnv(off), false, off);
  }
});
