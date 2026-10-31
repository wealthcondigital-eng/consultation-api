import crypto from 'node:crypto';

import { config } from '../config/env.js';
import { ApiError } from '../errors.js';
import { getStore } from '../store/index.js';
import { sendOtpSms } from './sms-india-hub.js';

/// Generation, storage and checking of the one-time code.
///
/// Everything security-relevant about the login lives here: how the code is
/// made, how it is stored, how often one may be asked for, and how many wrong
/// guesses end the attempt.

/// A uniformly distributed code of `OTP_LENGTH` digits, leading zeros kept.
///
/// `randomInt` rather than `Math.random`: the latter is seeded predictably and
/// a predictable OTP is not an OTP.
function generateCode() {
  const max = 10 ** config.otp.length;
  return String(crypto.randomInt(0, max)).padStart(config.otp.length, '0');
}

/// Keyed digest, so a leaked database alone does not yield live codes — an
/// attacker would need the JWT secret as well. Bound to the phone number so a
/// digest cannot be replayed against a different one.
function hashCode(phone, code) {
  return crypto
    .createHmac('sha256', config.jwt.secret)
    .update(`${phone}:${code}`)
    .digest('hex');
}

function hashesMatch(a, b) {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  // `timingSafeEqual` throws on a length mismatch, which cannot happen for two
  // SHA-256 digests, but the guard keeps a malformed stored value from
  // crashing the request.
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/// Refuses a request that comes too soon after the last one, or that is one of
/// too many in the window. Both are counted per phone number: the cost being
/// controlled is the SMS credit, and that is spent per destination.
async function assertSendAllowed(phone) {
  const windowStart = new Date(
    Date.now() - config.otp.sendWindowMinutes * 60_000,
  );

  const recent = await getStore().otp.recentForPhone(
    phone,
    windowStart,
    config.otp.maxSendsPerWindow,
  );

  const [newest] = recent;
  if (newest) {
    const elapsedSeconds = (Date.now() - newest.createdAt.getTime()) / 1000;
    const remaining = Math.ceil(
      config.otp.resendCooldownSeconds - elapsedSeconds,
    );

    if (remaining > 0) {
      throw ApiError.tooManyRequests(
        'otp_resend_too_soon',
        `Please wait ${remaining}s before asking for another code.`,
        { retryAfterSeconds: remaining },
      );
    }
  }

  if (recent.length >= config.otp.maxSendsPerWindow) {
    throw ApiError.tooManyRequests(
      'otp_send_limit_reached',
      'Too many codes requested. Please try again in a little while.',
      { retryAfterMinutes: config.otp.sendWindowMinutes },
    );
  }
}

/// Issues a code, texts it, and returns the id the app quotes back on verify.
///
/// A number whose account was deleted is not held back: it signs up again
/// like any new number — code, profile, consent — the moment its owner wants
/// to. There used to be a 24-hour hold; it was removed on 2026-10-05 at the
/// business's request.
export async function requestOtp(phone) {
  // A store-review number signs in with its fixed code and is never texted —
  // see `reviewAccounts` in config/env.js. Not rate-limited either: a
  // reviewer who signs in a dozen times in an afternoon must not be locked out
  // mid-review. Every other number takes the normal path below.
  const reviewCode = config.otp.reviewAccounts.get(phone);

  if (!reviewCode) await assertSendAllowed(phone);

  const code = reviewCode ?? generateCode();
  const now = Date.now();

  // Sent first, stored second. The other order would leave a usable code in
  // the database after a gateway failure, and the user would be staring at an
  // OTP screen for a message that never arrives.
  if (reviewCode) {
    console.log(`[otp] review account ${phone} - fixed code, no SMS sent`);
  } else {
    await sendOtpSms(phone, code);
  }

  const request = await getStore().otp.create({
    verificationId: crypto.randomUUID(),
    phone,
    codeHash: hashCode(phone, code),
    expiresAt: new Date(now + config.otp.ttlMinutes * 60_000),
    // Kept until the rate-limit window has also passed, or the send counter
    // would forget requests it still needs to count.
    purgeAt: new Date(
      now +
        Math.max(config.otp.ttlMinutes, config.otp.sendWindowMinutes) * 60_000,
    ),
  });

  return {
    verificationId: request.verificationId,
    expiresAt: request.expiresAt,
    resendAfterSeconds: config.otp.resendCooldownSeconds,
  };
}

/// Checks `code` against the request `verificationId` names.
///
/// Returns the phone number the code proved control of. Throws otherwise — and
/// the throw is always terminal for that request: a spent code, an expired one
/// and one out of attempts are all dead ends, by design.
export async function verifyOtp(verificationId, code) {
  const store = getStore();
  const request = await store.otp.findByVerificationId(verificationId);

  // A missing record is an expired one nine times out of ten: the sweep has
  // taken it. Same message either way, so a probe learns nothing.
  if (!request) {
    throw ApiError.badRequest(
      'otp_expired',
      'That code has expired. Request a new one.',
    );
  }

  if (request.consumedAt) {
    throw ApiError.badRequest(
      'otp_already_used',
      'That code has already been used. Request a new one.',
    );
  }

  if (request.expiresAt.getTime() < Date.now()) {
    throw ApiError.badRequest(
      'otp_expired',
      'That code has expired. Request a new one.',
    );
  }

  if (request.attempts >= config.otp.maxAttempts) {
    throw ApiError.tooManyRequests(
      'otp_attempts_exhausted',
      'Too many incorrect attempts. Request a new code.',
    );
  }

  if (!hashesMatch(request.codeHash, hashCode(request.phone, code))) {
    // Counted before the throw, so a wrong guess costs an attempt whatever the
    // client does next.
    const attempts = request.attempts + 1;
    await store.otp.update(verificationId, { attempts });

    const left = config.otp.maxAttempts - attempts;
    throw ApiError.badRequest(
      'otp_incorrect',
      left > 0
        ? 'That code is incorrect. Please try again.'
        : 'Too many incorrect attempts. Request a new code.',
      { attemptsRemaining: Math.max(left, 0) },
    );
  }

  await store.otp.update(verificationId, { consumedAt: new Date() });

  return request.phone;
}
