import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import { AppAuthModule } from '@/common/auth/app-auth.module';
import {
  Consultation,
  ConsultationSchema,
} from '@/database/schemas/consultation.schema';
import { Doctor, DoctorSchema } from '@/database/schemas/doctor.schema';
import { Payment, PaymentSchema } from '@/database/schemas/payment.schema';
import { NotificationsModule } from '@/notifications/notifications.module';

import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { PaymentsSweeper } from './payments.sweeper';
import { RazorpayClient } from './razorpay.client';

/// Money.
///
/// Registers `doctors` because the price of a consultation is the doctor's own
/// fee and has to be read from their record rather than taken from the request,
/// and `consultations` because a payment that settles a booking has to be able
/// to mark it paid — a held slot and a paid appointment are otherwise
/// indistinguishable on the doctor's dashboard.
///
/// It exports `PaymentsService` for one reason: refunds. A consultation that
/// ends unfulfilled has to give the money back, and the consultation module is
/// the one that knows it ended. The principle this module was built on still
/// holds — only this module talks to Razorpay — because the refund itself is
/// made in here; the caller only says which consultation and why.
@Module({
  imports: [
    AppAuthModule,
    // Confirmations and reminders, sent once the money is in. No cycle:
    // NotificationsModule knows nothing about payments.
    NotificationsModule,
    MongooseModule.forFeature([
      { name: Payment.name, schema: PaymentSchema },
      { name: Consultation.name, schema: ConsultationSchema },
      { name: Doctor.name, schema: DoctorSchema },
    ]),
  ],
  controllers: [PaymentsController],
  providers: [PaymentsService, RazorpayClient, PaymentsSweeper],
  exports: [PaymentsService],
})
export class PaymentsModule {}
