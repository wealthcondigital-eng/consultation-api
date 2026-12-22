import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  integrityRequestHash,
  judgeIntegrity,
  type IntegrityPayload,
} from '../src/integrity/play-integrity';

const now = 1_800_000_000_000;
const packageName = 'consult.nesliferesearch.com';
const requestHash = integrityRequestHash('booking_instant', 'nonce-1');

function genuine(): IntegrityPayload {
  return {
    requestDetails: {
      requestPackageName: packageName,
      requestHash,
      timestampMillis: String(now - 2_000),
    },
    appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED', versionCode: '25' },
    deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
    accountDetails: { appLicensingVerdict: 'LICENSED' },
    environmentDetails: { playProtectVerdict: 'NO_ISSUES' },
  };
}

test('request hash matches the app: sha256 hex of "<action>:<nonce>"', () => {
  // printf 'login:abc' | sha256sum. The app's IntegrityBridge.kt must produce
  // the same string, or every token is a request_hash_mismatch.
  assert.equal(
    integrityRequestHash('login', 'abc'),
    '775333d62532c8b1ece301386745b2033c6618e60bab89337dd488db4bbd3a53',
  );
  assert.notEqual(integrityRequestHash('login', 'abc'), integrityRequestHash('booking', 'abc'));
});

test('a Play-installed app on a genuine phone passes', () => {
  const verdict = judgeIntegrity(genuine(), { packageName, requestHash, now });
  assert.equal(verdict.outcome, 'pass');
  assert.deepEqual(verdict.reasons, []);
  assert.equal(verdict.versionCode, '25');
});

test('a token bound to another action does not pass', () => {
  const verdict = judgeIntegrity(genuine(), {
    packageName,
    requestHash: integrityRequestHash('payment_order', 'nonce-1'),
    now,
  });
  assert.deepEqual(verdict.reasons, ['request_hash_mismatch']);
});

test('a sideloaded copy on a rooted phone fails with both reasons', () => {
  const payload = genuine();
  payload.appIntegrity = { appRecognitionVerdict: 'UNRECOGNIZED_VERSION' };
  payload.deviceIntegrity = { deviceRecognitionVerdict: [] };
  payload.accountDetails = { appLicensingVerdict: 'UNLICENSED' };
  const verdict = judgeIntegrity(payload, { packageName, requestHash, now });
  assert.equal(verdict.outcome, 'fail');
  assert.deepEqual(verdict.reasons, ['app_not_recognized', 'unlicensed', 'device_not_trusted']);
});

test('an old replayed token is stale; an unevaluated licence is not a failure', () => {
  const payload = genuine();
  payload.requestDetails!.timestampMillis = String(now - 60 * 60 * 1000);
  payload.accountDetails = { appLicensingVerdict: 'UNEVALUATED' };
  const verdict = judgeIntegrity(payload, { packageName, requestHash, now });
  assert.deepEqual(verdict.reasons, ['stale_token']);
});

test('an empty payload fails on every check without throwing', () => {
  const verdict = judgeIntegrity({}, { packageName, requestHash, now });
  assert.equal(verdict.outcome, 'fail');
  assert.ok(verdict.reasons.includes('wrong_package'));
  assert.ok(verdict.reasons.includes('device_not_trusted'));
});
