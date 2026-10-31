import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { MongooseModule } from '@nestjs/mongoose';

import type { AppConfiguration } from '@/common/configuration';
import {
  AdminOtpRequest,
  AdminOtpRequestSchema,
} from '@/database/schemas/admin-otp-request.schema';
import { AdminUser, AdminUserSchema } from '@/database/schemas/admin-user.schema';
import {
  Consultation,
  ConsultationSchema,
} from '@/database/schemas/consultation.schema';
import { Doctor, DoctorSchema } from '@/database/schemas/doctor.schema';
import { DocumentsModule } from '@/documents/documents.module';
import {
  VerificationEvent,
  VerificationEventSchema,
} from '@/database/schemas/verification-event.schema';

import { AdminAuthController } from './auth/admin-auth.controller';
import { AdminAuthService } from './auth/admin-auth.service';
import { AdminOtpService } from './auth/admin-otp.service';
import { SmsService } from './auth/sms.service';
import { AdminJwtGuard } from './auth/admin-jwt.guard';
import { DoctorEarningsController } from './earnings/doctor-earnings.controller';
import { DoctorEarningsService } from './earnings/doctor-earnings.service';
import { DocumentUrlService } from './review/document-url.service';
import { AppUpdatesController } from './app-updates.controller';
import { ReviewController } from './review/review.controller';
import { ReviewService } from './review/review.service';

/// Everything behind `/admin`.
///
/// Its own `JwtModule` with its own secret, so an admin token and an app session
/// token are not interchangeable even if one secret leaks. The audience claim
/// checked in `AdminJwtGuard` is the second half of that separation.
///
/// `doctor_bank_accounts` is deliberately **not** registered here. No route in
/// this module should be able to read it, and the cheapest way to guarantee
/// that is to give the module no way to.
@Module({
  imports: [
    DocumentsModule,
    MongooseModule.forFeature([
      { name: AdminUser.name, schema: AdminUserSchema },
      { name: AdminOtpRequest.name, schema: AdminOtpRequestSchema },
      { name: Doctor.name, schema: DoctorSchema },
      // Read-only, for the doctor costing table. Nothing in this module writes
      // a consultation.
      { name: Consultation.name, schema: ConsultationSchema },
      { name: VerificationEvent.name, schema: VerificationEventSchema },
    ]),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService<AppConfiguration, true>) => ({
        secret: config.get('adminJwt.secret', { infer: true }),
      }),
    }),
  ],
  controllers: [
    AdminAuthController,
    ReviewController,
    DoctorEarningsController,
    AppUpdatesController,
  ],
  providers: [
    AdminAuthService,
    AdminOtpService,
    SmsService,
    AdminJwtGuard,
    ReviewService,
    DocumentUrlService,
    DoctorEarningsService,
  ],
})
export class AdminModule {}
