import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveUpdateMode } from '@/releases/update-mode';

const rows = [
  { versionCode: 20, updateMode: 'flexible' as const },
  { versionCode: 21, updateMode: 'immediate' as const },
  { versionCode: 22, updateMode: 'flexible' as const },
];

test('no releases means nothing is required', () => {
  assert.equal(resolveUpdateMode([], 19), 'flexible');
  assert.equal(resolveUpdateMode([]), 'flexible');
});

test('a phone below an immediate release must update, even past it', () => {
  // On 20: 21 is immediate, so the update to 22 is required too.
  assert.equal(resolveUpdateMode(rows, 20), 'immediate');
  assert.equal(resolveUpdateMode(rows, 18), 'immediate');
});

test('a phone already on or past the immediate release may put it off', () => {
  assert.equal(resolveUpdateMode(rows, 21), 'flexible');
  assert.equal(resolveUpdateMode(rows, 22), 'flexible');
});

test('rows written before the field existed count as flexible', () => {
  assert.equal(resolveUpdateMode([{ versionCode: 30 }], 1), 'flexible');
  assert.equal(
    resolveUpdateMode([{ versionCode: 30, updateMode: null }], 1),
    'flexible',
  );
});

test('without the current build, only the newest release decides', () => {
  assert.equal(resolveUpdateMode(rows), 'flexible');
  assert.equal(
    resolveUpdateMode([...rows, { versionCode: 23, updateMode: 'immediate' }]),
    'immediate',
  );
});
