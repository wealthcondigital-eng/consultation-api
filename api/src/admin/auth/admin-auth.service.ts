import { Injectable, UnauthorizedException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as argon2 from 'argon2';

import { AdminUser, AdminUserDoc } from '@/database/schemas/admin-user.schema';
import type { AppConfiguration } from '@/common/configuration';

export interface AdminTokenClaims {
  sub: string;
  role: string;
}

@Injectable()
export class AdminAuthService {
  private readonly logger = new Logger(AdminAuthService.name);

  constructor(
    @InjectModel(AdminUser.name) private readonly admins: Model<AdminUser>,
    private readonly jwt: JwtService,
    private readonly config: ConfigService<AppConfiguration, true>,
  ) {}

  /// Verifies credentials and mints a console session.
  ///
  /// One message for a wrong email and a wrong password alike. Distinguishing
  /// them turns the form into a way to test which addresses have administrator
  /// accounts, which is the first thing worth knowing before attacking one.
  async signIn(email: string, password: string) {
    const admin = await this.admins.findOne({ email: email.trim().toLowerCase() });

    // The hash is still verified when no record matched, against a throwaway
    // value, so a missing account and a wrong password take the same time. A
    // fast "no" is itself an answer.
    const hash = admin?.passwordHash ?? DUMMY_HASH;
    const passwordMatches = await argon2.verify(hash, password).catch(() => false);

    if (!admin || !passwordMatches || !admin.isActive) {
      this.logger.warn(`admin sign-in refused for ${email}`);
      throw new UnauthorizedException({
        code: 'credentials_invalid',
        message: 'That email and password do not match an administrator.',
      });
    }

    return this.issueSession(admin);
  }

  /// Mints a session for the administrator holding `phone`.
  ///
  /// Called only after `AdminOtpService.verify` has accepted a code, and it
  /// re-reads the administrator rather than trusting the number that came back:
  /// a code issued five minutes ago must not sign in an account deactivated
  /// since, which is the same reasoning as `findActiveById`.
  ///
  /// A number with no active administrator throws the same refusal a wrong
  /// password does. In practice `AdminOtpService` never sends a code to such a
  /// number, so reaching this is either a deactivation mid-flow or a bug — and
  /// neither should end in a session.
  async signInWithPhone(phone: string) {
    const admin = await this.admins.findOne({ phone, isActive: true });

    if (!admin) {
      this.logger.warn('admin sign-in refused: verified number is not an administrator');
      throw new UnauthorizedException({
        code: 'credentials_invalid',
        message: 'That number does not match an administrator.',
      });
    }

    return this.issueSession(admin);
  }

  /// The one place a console token is minted, so the email and phone paths
  /// cannot drift on claims, audience or lifetime.
  private async issueSession(admin: AdminUserDoc) {
    admin.lastLoginAt = new Date();
    await admin.save();

    const claims: AdminTokenClaims = { sub: admin.id, role: admin.role };

    const token = await this.jwt.signAsync(claims, {
      // The audience is the wall between this token and an app session. The
      // guard verifies it, so a patient's token cannot reach an admin route.
      audience: this.config.get('adminJwt.audience', { infer: true }),
      expiresIn: `${this.config.get('adminJwt.ttlHours', { infer: true })}h`,
    });

    return {
      token,
      admin: {
        id: admin.id,
        email: admin.email,
        fullName: admin.fullName,
        role: admin.role,
      },
    };
  }

  /// Re-reads the administrator named by a verified token.
  ///
  /// Looked up rather than trusted from the claims — the same reasoning as
  /// `requireAuth` in the Express service: an administrator deactivated since
  /// their token was issued must stop working immediately, and the role in an
  /// old token may be stale.
  /// A `sub` that is not an object id is rejected before the query rather than
  /// left to Mongoose, which answers a malformed one with a `CastError` — not
  /// an `HttpException`, so it reached the caller as a 500 "Something went
  /// wrong" where a token naming no real administrator deserves a 401.
  /// `AppJwtGuard` already guards its own lookup the same way.
  async findActiveById(id: string): Promise<AdminUserDoc> {
    if (!Types.ObjectId.isValid(id)) {
      throw new UnauthorizedException({
        code: 'session_invalid',
        message: 'Your session has ended. Please sign in again.',
      });
    }

    const admin = await this.admins.findById(id);

    if (!admin || !admin.isActive) {
      throw new UnauthorizedException({
        code: 'session_invalid',
        message: 'Your session has ended. Please sign in again.',
      });
    }

    return admin;
  }

  static hashPassword(password: string): Promise<string> {
    return argon2.hash(password, { type: argon2.argon2id });
  }
}

/// A real argon2id hash of a random string, so `verify` does the same work when
/// no account matched. Never matches anything.
const DUMMY_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$c29tZS1zYWx0LXZhbHVl$8Zq0kIeVJ0KcJ6l3Zq4kM8mLQ2Yl0nH0aXpQ3vJ4tZY';
