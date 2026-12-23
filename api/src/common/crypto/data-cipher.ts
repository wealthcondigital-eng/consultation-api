import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  type DecipherGCM,
} from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';

/// Encryption of what the database holds about people, on top of the disk
/// encryption Atlas already does.
///
/// Disk encryption protects against a stolen drive. It does nothing about a
/// leaked connection string, a database dump or a backup that ends up
/// somewhere it should not — all of which hand over plaintext. So the
/// sensitive parts are encrypted here, before they reach the driver, under a
/// key the database never sees: medical history, payout details, call
/// transcripts, and every uploaded file and recording.
///
/// One master key, `DATA_ENCRYPTION_KEY` (32 random bytes, base64), from which
/// a separate key is derived per use, so a weakness in one mode cannot spill
/// into another:
///  * text fields and documents — AES-256-GCM, which also detects tampering;
///  * recordings — AES-256-CTR, because a player seeks, and CTR can start
///    decrypting at any byte.
///
/// Values written before encryption existed carry no prefix and are read as
/// they are, so turning this on needs no migration.
///
/// **Losing the key loses the data.** It lives only in the server's `.env`;
/// keep a copy somewhere safe and offline.

const FIELD_PREFIX = 'enc1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;

interface Keys {
  fields: Buffer;
  files: Buffer;
  media: Buffer;
}

let cached: Keys | null | undefined;

function keys(): Keys | null {
  if (cached !== undefined) return cached;

  const raw = process.env.DATA_ENCRYPTION_KEY?.trim();
  if (!raw) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'DATA_ENCRYPTION_KEY is not set. Refusing to store personal data ' +
          'unencrypted in production.',
      );
    }
    cached = null;
    return cached;
  }

  const master = Buffer.from(raw, 'base64');
  if (master.length !== 32) {
    throw new Error('DATA_ENCRYPTION_KEY must be 32 bytes, base64-encoded.');
  }

  const derive = (info: string) =>
    Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), info, 32));

  cached = {
    fields: derive('teleconsult/fields/v1'),
    files: derive('teleconsult/files/v1'),
    media: derive('teleconsult/media/v1'),
  };
  return cached;
}

/// Fails the boot rather than the first write, when the key is missing in
/// production or malformed anywhere.
export function assertDataKey(): { encrypting: boolean } {
  return { encrypting: keys() !== null };
}

/// For tests: forget the key read from the environment.
export function resetDataKeyForTests(): void {
  cached = undefined;
}

// --- Text fields -----------------------------------------------------------

export function isEncrypted(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(FIELD_PREFIX);
}

export function encryptText(plain: string): string {
  const k = keys();
  if (!k || plain === '' || isEncrypted(plain)) return plain;

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', k.fields, iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return FIELD_PREFIX + Buffer.concat([iv, tag, body]).toString('base64');
}

export function decryptText(value: string): string {
  if (!isEncrypted(value)) return value;

  const k = keys();
  if (!k) {
    throw new Error('Encrypted data found but DATA_ENCRYPTION_KEY is not set.');
  }

  const packed = Buffer.from(value.slice(FIELD_PREFIX.length), 'base64');
  const iv = packed.subarray(0, IV_BYTES);
  const tag = packed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const body = packed.subarray(IV_BYTES + TAG_BYTES);

  const decipher = createDecipheriv('aes-256-gcm', k.fields, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}

export function encryptNullable(value: string | null | undefined): string | null {
  return value == null ? null : encryptText(value);
}

export function decryptNullable(value: string | null | undefined): string | null {
  return value == null ? null : decryptText(value);
}

export function encryptList(values: readonly string[] | null | undefined): string[] {
  return (values ?? []).map(encryptText);
}

export function decryptList(values: readonly string[] | null | undefined): string[] {
  return (values ?? []).map(decryptText);
}

// --- Documents (whole files, GCM) -----------------------------------------

/// Stored beside an encrypted file, in its GridFS metadata.
export interface FileSeal {
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
}

/// Encrypts a whole file. Null when encryption is off (development without a
/// key), in which case the caller stores the bytes as they are.
export function sealFile(bytes: Buffer): { bytes: Buffer; seal: FileSeal } | null {
  const k = keys();
  if (!k) return null;

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', k.files, iv);
  const body = Buffer.concat([cipher.update(bytes), cipher.final()]);

  return {
    bytes: body,
    seal: {
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
    },
  };
}

export function isFileSeal(value: unknown): value is FileSeal {
  const seal = value as Partial<FileSeal> | null | undefined;
  return (
    seal?.alg === 'aes-256-gcm' &&
    typeof seal.iv === 'string' &&
    typeof seal.tag === 'string'
  );
}

/// A stream that decrypts a sealed file. A file that was altered in storage
/// fails at the end with an error rather than reaching the reader intact.
export function openSealStream(seal: FileSeal): Transform {
  const k = keys();
  if (!k) {
    throw new Error('Encrypted file found but DATA_ENCRYPTION_KEY is not set.');
  }

  const decipher: DecipherGCM = createDecipheriv(
    'aes-256-gcm',
    k.files,
    Buffer.from(seal.iv, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(seal.tag, 'base64'));
  return decipher;
}

// --- Recordings (streams, CTR) --------------------------------------------

/// Stored beside an encrypted recording or recording part.
export interface MediaSeal {
  alg: 'aes-256-ctr';
  iv: string;
}

export function isMediaSeal(value: unknown): value is MediaSeal {
  const seal = value as Partial<MediaSeal> | null | undefined;
  return seal?.alg === 'aes-256-ctr' && typeof seal.iv === 'string';
}

/// A fresh seal for a new recording file. Null when encryption is off.
export function newMediaSeal(): MediaSeal | null {
  if (!keys()) return null;
  return { alg: 'aes-256-ctr', iv: randomBytes(16).toString('base64') };
}

/// Encrypts or decrypts — the same operation in CTR — a stream that starts
/// at byte [offset] of the file, so a range request can begin anywhere.
export function mediaCipher(seal: MediaSeal, offset = 0): Transform {
  const k = keys();
  if (!k) {
    throw new Error('Encrypted recording found but DATA_ENCRYPTION_KEY is not set.');
  }

  const block = Math.floor(offset / 16);
  const skip = offset % 16;
  const counter = addToCounter(Buffer.from(seal.iv, 'base64'), block);
  const cipher = createCipheriv('aes-256-ctr', k.media, counter);

  // Burn the keystream for the bytes of the first block before [offset].
  if (skip > 0) cipher.update(Buffer.alloc(skip));

  return cipher as unknown as Transform;
}

/// `iv + n` as a 128-bit big-endian counter, which is how CTR counts blocks.
function addToCounter(iv: Buffer, n: number): Buffer {
  const out = Buffer.from(iv);
  let carry = BigInt(n);
  for (let i = 15; i >= 0 && carry > 0n; i--) {
    const sum = BigInt(out[i]) + (carry & 0xffn);
    out[i] = Number(sum & 0xffn);
    carry = (carry >> 8n) + (sum >> 8n);
  }
  return out;
}

/// Passes bytes through untouched: what an unencrypted file is read with.
export function passThrough(): Transform {
  return new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback) {
      done(null, chunk);
    },
  });
}
