import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  feeForMode,
  hasFeeFilter,
  isValidFee,
} from '../src/common/consultation-fee';

test('zero, negatives, fractions and nulls are not fees', () => {
  for (const value of [0, -1, 0.5, 499.99, null, undefined, NaN, '500', 100001]) {
    assert.equal(isValidFee(value), false, `accepted ${String(value)}`);
  }
  for (const value of [1, 300, 100000]) {
    assert.equal(isValidFee(value), true, `refused ${value}`);
  }
});

test('a stored 0 prices nothing, so the doctor cannot be booked', () => {
  assert.equal(feeForMode({ video: 0, audio: 0 }, 'video'), null);
  assert.equal(feeForMode({ video: 0, audio: 0 }, 'audio'), null);
  assert.equal(feeForMode(null, 'video'), null);
});

test('audio falls back to a valid video fee, never to a zero one', () => {
  assert.equal(feeForMode({ video: 500, audio: null }, 'audio'), 500);
  assert.equal(feeForMode({ video: 500, audio: 0 }, 'audio'), 500);
  assert.equal(feeForMode({ video: 500, audio: 300 }, 'audio'), 300);
  assert.equal(feeForMode({ video: 0, audio: 300 }, 'video'), null);
});

test('the query filter starts at the same floor', () => {
  assert.deepEqual(hasFeeFilter('video'), {
    'fees.video': { $gte: 1, $lte: 100000 },
  });
  assert.ok('$or' in hasFeeFilter('audio'));
});
