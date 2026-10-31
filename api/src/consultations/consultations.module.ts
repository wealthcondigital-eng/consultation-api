import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import { AppAuthModule } from '@/common/auth/app-auth.module';
import { PaymentsModule } from '@/payments/payments.module';
import {
  Consultation,
  ConsultationSchema,
} from '@/database/schemas/consultation.schema';
import { Doctor, DoctorSchema } from '@/database/schemas/doctor.schema';
import { Patient, PatientSchema } from '@/database/schemas/patient.schema';
import { Payment, PaymentSchema } from '@/database/schemas/payment.schema';

import { ConsultationsController } from './consultations.controller';
import { ConsultationsService } from './consultations.service';
import { SignallingService } from './signalling.service';

/// The instant-consultation broker.
///
/// Registers `doctors` and `patients` as well as its own collection because
/// matching reads the roster and the doctor's fee, and a request has to carry
/// the patient's name for the doctor to see who is calling. It exports the
/// service so `DoctorsModule` can build the dashboard from the same rows rather
/// than growing a second copy of what "today's consultations" means.
@Module({
  imports: [
    AppAuthModule,
    // For refunds only — see `PaymentsService.refundUnfulfilled`. Not a cycle:
    // PaymentsModule registers the consultations *collection*, it does not
    // import this module.
    PaymentsModule,
    MongooseModule.forFeature([
      { name: Consultation.name, schema: ConsultationSchema },
      { name: Doctor.name, schema: DoctorSchema },
      { name: Patient.name, schema: PatientSchema },
      // The collection, not PaymentsModule's service. A service import would be
      // a cycle - PaymentsModule already reads consultations to mark a booking
      // paid - and all that is needed here is one update.
      { name: Payment.name, schema: PaymentSchema },
    ]),
  ],
  controllers: [ConsultationsController],
  providers: [ConsultationsService, SignallingService],
  exports: [ConsultationsService],
})
export class ConsultationsModule {}
