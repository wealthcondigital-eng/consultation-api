import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import { AppAuthModule } from '@/common/auth/app-auth.module';
import {
  Consultation,
  ConsultationSchema,
} from '@/database/schemas/consultation.schema';
import {
  DeviceToken,
  DeviceTokenSchema,
} from '@/database/schemas/device-token.schema';
import { Doctor, DoctorSchema } from '@/database/schemas/doctor.schema';
import {
  Notification,
  NotificationSchema,
} from '@/database/schemas/notification.schema';
import { Payment, PaymentSchema } from '@/database/schemas/payment.schema';
import { User, UserSchema } from '@/database/schemas/user.schema';
import { Patient, PatientSchema } from '@/database/schemas/patient.schema';
import { DocumentsModule } from '@/documents/documents.module';
import { RecordingsModule } from '@/recordings/recordings.module';

import { PatientsController } from './patients.controller';
import { PatientsService } from './patients.service';

/// Everything behind `/patients`, served to the app under an app session token.
///
/// No admin route reaches into this module, and it registers no admin schema:
/// a reviewer approving a doctor's credentials has no reason to be able to read
/// patients, and the cheapest way to guarantee that is to give the two modules
/// no shared surface.
///
/// It registers `consultations` and `doctors` read-only in practice — the
/// dashboard's numbers and the appointment list are real rows rather than
/// stored counters, exactly as `DoctorsService.dashboard` computes the doctor's
/// side. Both modules querying `consultations` directly is the deliberate
/// alternative to importing each other's services, which would be a cycle.
///
/// `DocumentsModule` is here for one reason: a patient's avatar goes into the
/// same GridFS store a doctor's certificate does, under an `avatars/` prefix
/// rather than `doctors/`, so `ownedBy` cannot be satisfied across the two.
@Module({
  imports: [
    AppAuthModule,
    DocumentsModule,
    // For `deleteAccount` only: a patient's call recordings go with them.
    RecordingsModule,
    MongooseModule.forFeature([
      { name: Patient.name, schema: PatientSchema },
      { name: Consultation.name, schema: ConsultationSchema },
      { name: Doctor.name, schema: DoctorSchema },
      // Read-only, for the receipt on each appointment row — whether the
      // consultation was paid, failed or refunded, and Razorpay's reference.
      { name: Payment.name, schema: PaymentSchema },
      // Only `deleteAccount` touches these two, and it has to: erasing a
      // person means the identity row goes too, or the account signs straight
      // back in. See `PatientsService.deleteAccount`.
      { name: User.name, schema: UserSchema },
      { name: DeviceToken.name, schema: DeviceTokenSchema },
      // Also `deleteAccount`'s: the patient-side reminders go with the patient.
      { name: Notification.name, schema: NotificationSchema },
    ]),
  ],
  controllers: [PatientsController],
  providers: [PatientsService],
})
export class PatientsModule {}
