// The login service's copy of the Play Integrity rules must agree with the
// API's (api/test/play-integrity.test.ts): same hash, same verdicts.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { integrityRequestHash, judgeIntegrity } from '../src/services/play-integrity.js';

const now = 1_800_000_000_000;
const packageName = 'consult.nesliferesearch.com';
const requestHash = integrityRequestHash('login', 'nonce-1');

test('request hash is sha256 hex of "<action>:<nonce>", as in the app and the API', () => {
  assert.equal(
    integrityRequestHash('login', 'abc'),
    '775333d62532c8b1ece301386745b2033c6618e60bab89337dd488db4bbd3a53',
  );
});

test('genuine passes; sideloaded on a rooted phone fails', () => {
  const genuine = {
    requestDetails: { requestPackageName: packageName, requestHash, timestampMillis: String(now) },
    appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED' },
    deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
    accountDetails: { appLicensingVerdict: 'LICENSED' },
  };
  assert.equal(judgeIntegrity(genuine, { packageName, requestHash, now }).outcome, 'pass');

  const tampered = {
    ...genuine,
    appIntegrity: { appRecognitionVerdict: 'UNRECOGNIZED_VERSION' },
    deviceIntegrity: { deviceRecognitionVerdict: [] },
  };
  assert.deepEqual(judgeIntegrity(tampered, { packageName, requestHash, now }).reasons, [
    'app_not_recognized',
    'device_not_trusted',
  ]);
});
