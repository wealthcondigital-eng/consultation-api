import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { after, beforeEach, test } from 'node:test';

import {
  assertDataKey,
  decryptList,
  decryptNullable,
  decryptText,
  encryptList,
  encryptNullable,
  encryptText,
  isEncrypted,
  mediaCipher,
  newMediaSeal,
  openSealStream,
  resetDataKeyForTests,
  sealFile,
} from '../src/common/crypto/data-cipher';

const original = { key: process.env.DATA_ENCRYPTION_KEY, env: process.env.NODE_ENV };

beforeEach(() => {
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  process.env.NODE_ENV = 'test';
  resetDataKeyForTests();
});

after(() => {
  process.env.DATA_ENCRYPTION_KEY = original.key;
  process.env.NODE_ENV = original.env;
  resetDataKeyForTests();
});

test('text round-trips and is not stored as written', () => {
  const plain = 'Type 2 diabetes — metformin 500 mg';
  const sealed = encryptText(plain);

  assert.ok(isEncrypted(sealed));
  assert.ok(!sealed.includes('diabetes'));
  assert.equal(decryptText(sealed), plain);
  // A fresh IV every time, so equal values do not look equal in the database.
  assert.notEqual(encryptText(plain), sealed);
});

test('lists, nulls and old plaintext values', () => {
  assert.deepEqual(decryptList(encryptList(['Asthma', 'Penicillin'])), [
    'Asthma',
    'Penicillin',
  ]);
  assert.equal(encryptNullable(null), null);
  assert.equal(decryptNullable(encryptNullable('note')), 'note');
  // Written before encryption existed: read as it is.
  assert.equal(decryptText('1234567890'), '1234567890');
  assert.deepEqual(decryptList(undefined), []);
});

test('a tampered field is refused, not misread', () => {
  const sealed = encryptText('HDFC0001234');
  const bytes = Buffer.from(sealed.slice('enc1:'.length), 'base64');
  bytes[bytes.length - 1] ^= 1;
  assert.throws(() => decryptText(`enc1:${bytes.toString('base64')}`));
});

test('the wrong key cannot read a field', () => {
  const sealed = encryptText('secret');
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  resetDataKeyForTests();
  assert.throws(() => decryptText(sealed));
});

test('production refuses to run without a key; a bad key is refused anywhere', () => {
  delete process.env.DATA_ENCRYPTION_KEY;
  process.env.NODE_ENV = 'production';
  resetDataKeyForTests();
  assert.throws(() => assertDataKey(), /DATA_ENCRYPTION_KEY/);

  process.env.NODE_ENV = 'test';
  process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(16).toString('base64');
  resetDataKeyForTests();
  assert.throws(() => assertDataKey(), /32 bytes/);

  delete process.env.DATA_ENCRYPTION_KEY;
  resetDataKeyForTests();
  assert.deepEqual(assertDataKey(), { encrypting: false });
  assert.equal(encryptText('plain in development'), 'plain in development');
});

test('a sealed file decrypts back to the same bytes, and detects tampering', async () => {
  const file = randomBytes(70_000);
  const sealed = sealFile(file);
  assert.ok(sealed);
  assert.equal(sealed.bytes.length, file.length);
  assert.notDeepEqual(sealed.bytes, file);

  const back = await buffer(Readable.from([sealed.bytes]).pipe(openSealStream(sealed.seal)));
  assert.deepEqual(back, file);

  const tampered = Buffer.from(sealed.bytes);
  tampered[10] ^= 1;
  await assert.rejects(
    buffer(Readable.from([tampered]).pipe(openSealStream(sealed.seal))),
  );
});

test('a recording decrypts from any byte, so seeking works', async () => {
  const audio = randomBytes(5_000);
  const seal = newMediaSeal();
  assert.ok(seal);

  const encrypted = await buffer(Readable.from([audio]).pipe(mediaCipher(seal)));
  assert.notDeepEqual(encrypted, audio);

  for (const [start, end] of [
    [0, 4_999],
    [1, 16],
    [15, 17],
    [16, 31],
    [1_234, 3_210],
    [4_990, 4_999],
  ]) {
    const slice = encrypted.subarray(start, end + 1);
    const plain = await buffer(Readable.from([slice]).pipe(mediaCipher(seal, start)));
    assert.deepEqual(plain, audio.subarray(start, end + 1), `range ${start}-${end}`);
  }
});

test('the CTR counter carries across bytes', async () => {
  // An IV ending in 0xff… forces the block counter to carry.
  const seal = { alg: 'aes-256-ctr' as const, iv: Buffer.alloc(16, 0xff).toString('base64') };
  const audio = randomBytes(64);
  const encrypted = await buffer(Readable.from([audio]).pipe(mediaCipher(seal)));
  const tail = await buffer(
    Readable.from([encrypted.subarray(32)]).pipe(mediaCipher(seal, 32)),
  );
  assert.deepEqual(tail, audio.subarray(32));
});
