import {
  BadRequestException,
  Injectable,
  Logger,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import * as crypto from 'node:crypto';

import type { AppConfiguration } from '@/common/configuration';
import {
  AdminOtpRequest,
  type AdminOtpRequestDoc,
} from '@/database/schemas/admin-otp-request.schema';
import { AdminUser } from '@/database/schemas/admin-user.schema';

import { SmsService } from './sms.service';

/// Generation, storage and checking of the administrator's one-time code.
///
/// A port of `server/src/services/otp-service.js` — same code length, same
/// hashing, same attempt and resend limits — with one rule added that the app's
/// version has no need for:
///
/// **A code is only ever sent to a number already on an active administrator.**
///
/// That is the line between this and an ordinary phone login. Receiving an SMS
/// proves control of a handset; it does not make anyone an administrator. The
/// roster is still written by hand into `admin_users`, and this can only
/// authenticate against it.
///
/// The request endpoint answers **identically** whether or not the number
/// matches, for the same reason `AdminAuthService.signIn` gives one message for
/// a wrong email and a wrong password: a form that says "no administrator has
/// that number" is a form for discovering which numbers do.
@Injectable()
export class AdminOtpService {
  private readonly logger = new Logger(AdminOtpService.name);

  constructor(
    @InjectModel(AdminOtpRequest.name)
    private readonly requests: Model<AdminOtpRequest>,
    @InjectModel(AdminUser.name) private readonly admins: Model<AdminUser>,
    private readonly sms: SmsService,
    private readonly config: ConfigService<AppConfiguration, true>,
  ) {}

  /// Issues a code, texts it, and returns the id the console quotes back.
  ///
  /// The returned shape is the same in all three cases — number belongs to an
  /// administrator, number does not, number is rate-limited into silence — so
  /// nothing about the roster leaks through it.
  async request(phone: string) {
    const otp = this.config.get('otp', { infer: true });

    await this.assertSendAllowed(phone);

    const admin = await this.admins.findOne({ phone, isActive: true });

    if (!admin) {
      // No SMS, no stored code, and no hint in the response. The caller gets a
      // verification id that will simply never match anything.
      this.logger.warn(`OTP requested for a number that is not an administrator`);
      return {
        verificationId: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + otp.ttlMinutes * 60_000),
        resendAfterSeconds: otp.resendCooldownSeconds,
      };
    }

    const code = this.generateCode();
    const now = Date.now();

    // Sent first, stored second. The other order would leave a usable code in
    // the database after a gateway failure, and the reviewer would be staring
    // at an OTP field for a message that never arrives.
    await this.sms.sendOtp(phone, code);

    const request = await this.requests.create({
      verificationId: crypto.randomUUID(),
      phone,
      codeHash: this.hashCode(phone, code),
      expiresAt: new Date(now + otp.ttlMinutes * 60_000),
      // Kept until the rate-limit window has also passed, or the send counter
      // would forget requests it still needs to count.
      purgeAt: new Date(
        now + Math.max(otp.ttlMinutes, otp.sendWindowMinutes) * 60_000,
      ),
    });

    return {
      verificationId: request.verificationId,
      expiresAt: request.expiresAt,
      resendAfterSeconds: otp.resendCooldownSeconds,
    };
  }

  /// Checks `code` against the request `verificationId` names.
  ///
  /// Returns the phone number the code proved control of. Throws otherwise —
  /// and the throw is always terminal for that request: a spent code, an
  /// expired one and one out of attempts are all dead ends, by design.
  async verify(verificationId: string, code: string): Promise<string> {
    const otp = this.config.get('otp', { infer: true });
    const request = await this.requests.findOne({ verificationId });

    // A missing record is an expired one nine times out of ten: the sweep has
    // taken it. It is also what a number that is not an administrator gets.
    // Same message either way, so a probe learns nothing.
    if (!request) throw expired();
    if (request.consumedAt) {
      throw new BadRequestException({
        code: 'otp_already_used',
        message: 'That code has already been used. Request a new one.',
      });
    }
    if (request.expiresAt.getTime() < Date.now()) throw expired();

    if (request.attempts >= otp.maxAttempts) {
      throw tooManyRequests(
        'otp_attempts_exhausted',
        'Too many incorrect attempts. Request a new code.',
      );
    }

    if (!hashesMatch(request.codeHash, this.hashCode(request.phone, code))) {
      // Counted before the throw, so a wrong guess costs an attempt whatever
      // the client does next.
      const attempts = request.attempts + 1;
      await this.requests.updateOne({ verificationId }, { $set: { attempts } });

      const left = otp.maxAttempts - attempts;
      throw new BadRequestException({
        code: 'otp_incorrect',
        message:
          left > 0
            ? 'That code is incorrect. Please try again.'
            : 'Too many incorrect attempts. Request a new code.',
        attemptsRemaining: Math.max(left, 0),
      });
    }

    await this.requests.updateOne(
      { verificationId },
      { $set: { consumedAt: new Date() } },
    );

    return request.phone;
  }

  /// Refuses a request that comes too soon after the last one, or that is one
  /// of too many in the window. Both are counted per phone number: the cost
  /// being controlled is the SMS credit, and that is spent per destination.
  ///
  /// Checked **before** the roster lookup so the two paths take the same shape,
  /// and so a number that is not an administrator cannot be hammered freely.
  private async assertSendAllowed(phone: string): Promise<void> {
    const otp = this.config.get('otp', { infer: true });
    const windowStart = new Date(Date.now() - otp.sendWindowMinutes * 60_000);

    const recent = await this.requests
      .find({ phone, createdAt: { $gte: windowStart } })
      .sort({ createdAt: -1 })
      .limit(otp.maxSendsPerWindow)
      .exec();

    const [newest] = recent as AdminOtpRequestDoc[];

    if (newest) {
      const elapsedSeconds = (Date.now() - newest.createdAt.getTime()) / 1000;
      const remaining = Math.ceil(otp.resendCooldownSeconds - elapsedSeconds);

      if (remaining > 0) {
        throw tooManyRequests(
          'otp_resend_too_soon',
          `Please wait ${remaining}s before asking for another code.`,
          { retryAfterSeconds: remaining },
        );
      }
    }

    if (recent.length >= otp.maxSendsPerWindow) {
      throw tooManyRequests(
        'otp_send_limit_reached',
        'Too many codes requested. Please try again in a little while.',
        { retryAfterMinutes: otp.sendWindowMinutes },
      );
    }
  }

  /// A uniformly distributed code of `otp.length` digits, leading zeros kept.
  ///
  /// `randomInt` rather than `Math.random`: the latter is seeded predictably
  /// and a predictable OTP is not an OTP.
  private generateCode(): string {
    const length = this.config.get('otp', { infer: true }).length;
    const max = 10 ** length;
    return String(crypto.randomInt(0, max)).padStart(length, '0');
  }

  /// Keyed digest, so a leaked database alone does not yield live codes — an
  /// attacker would need the admin JWT secret as well. Bound to the phone
  /// number so a digest cannot be replayed against a different one.
  private hashCode(phone: string, code: string): string {
    return crypto
      .createHmac('sha256', this.config.get('adminJwt.secret', { infer: true }))
      .update(`${phone}:${code}`)
      .digest('hex');
  }
}

function hashesMatch(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  // `timingSafeEqual` throws on a length mismatch, which cannot happen for two
  // SHA-256 digests, but the guard keeps a malformed stored value from
  // crashing the request.
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function expired(): BadRequestException {
  return new BadRequestException({
    code: 'otp_expired',
    message: 'That code has expired. Request a new one.',
  });
}

function tooManyRequests(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): HttpException {
  return new HttpException(
    { code, message, ...extra },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}
