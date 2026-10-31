import { Body, Controller, Get, HttpCode, Post, UseGuards, BadRequestException } from '@nestjs/common';
import { IsEmail, IsString, Length, MinLength } from 'class-validator';

import { AdminAuthService } from './admin-auth.service';
import { AdminOtpService } from './admin-otp.service';
import { Admin, AdminJwtGuard, type CurrentAdmin } from './admin-jwt.guard';
import { toE164 } from './sms.service';

class LoginDto {
  @IsEmail({}, { message: 'Enter a valid work email address.' })
  email!: string;

  @IsString()
  @MinLength(8, { message: 'Passwords are at least 8 characters.' })
  password!: string;
}

class OtpRequestDto {
  @IsString({ message: 'Enter your mobile number.' })
  phone!: string;
}

class OtpVerifyDto {
  @IsString()
  verificationId!: string;

  /// Length is not pinned to `OTP_LENGTH` here because a DTO cannot read
  /// configuration. The range covers every code this service would issue; the
  /// digits themselves are checked against the stored digest, which is the
  /// only check that decides anything.
  @IsString()
  @Length(4, 8, { message: 'Enter the code from the message.' })
  code!: string;
}

@Controller('admin')
export class AdminAuthController {
  constructor(
    private readonly auth: AdminAuthService,
    private readonly otp: AdminOtpService,
  ) {}

  /// `POST /admin/auth/login` → `{ token, admin: { id, email, fullName, role } }`
  ///
  /// The exact body the console's `ApiAdminAuthDataSource` expects.
  @Post('auth/login')
  @HttpCode(200)
  login(@Body() body: LoginDto) {
    return this.auth.signIn(body.email, body.password);
  }

  /// `POST /admin/auth/otp/request` → `{ verificationId, expiresAt, resendAfterSeconds }`
  ///
  /// Answers the same shape whether or not the number belongs to an
  /// administrator — see `AdminOtpService`. A code is only ever *sent* to one
  /// that does.
  @Post('auth/otp/request')
  @HttpCode(200)
  async requestOtp(@Body() body: OtpRequestDto) {
    const phone = toE164(body.phone);

    if (!phone) {
      throw new BadRequestException({
        code: 'phone_invalid',
        message: 'Enter a 10-digit Indian mobile number.',
      });
    }

    return this.otp.request(phone);
  }

  /// `POST /admin/auth/otp/verify` → the same `{ token, admin }` the password
  /// route returns, so the console stores a session identically either way.
  @Post('auth/otp/verify')
  @HttpCode(200)
  async verifyOtp(@Body() body: OtpVerifyDto) {
    const phone = await this.otp.verify(body.verificationId, body.code);
    return this.auth.signInWithPhone(phone);
  }

  /// `GET /admin/me` → `{ isAdmin, admin }`
  ///
  /// What the Flutter app's `ApiAdminRemoteDataSource.isAdmin()` calls. It only
  /// reads `isAdmin`; reaching this route at all already proves it, since the
  /// guard would have refused otherwise.
  @Get('me')
  @UseGuards(AdminJwtGuard)
  me(@Admin() admin: CurrentAdmin) {
    return { isAdmin: true, admin };
  }
}
