import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import { AppAuthModule } from '@/common/auth/app-auth.module';
import {
  Consultation,
  ConsultationSchema,
} from '@/database/schemas/consultation.schema';
import {
  DoctorBankAccount,
  DoctorBankAccountSchema,
} from '@/database/schemas/doctor-bank-account.schema';
import { Doctor, DoctorSchema } from '@/database/schemas/doctor.schema';
import { Patient, PatientSchema } from '@/database/schemas/patient.schema';
import { DocumentsModule } from '@/documents/documents.module';
import {
  VerificationEvent,
  VerificationEventSchema,
} from '@/database/schemas/verification-event.schema';

import { DoctorDirectoryController } from './doctor-directory.controller';
import { DoctorPracticeController } from './doctor-practice.controller';
import { DoctorPracticeService } from './doctor-practice.service';
import { DoctorsController } from './doctors.controller';
import { DoctorsService } from './doctors.service';

/// Everything behind `/doctors` that a **doctor** calls about themselves.
///
/// Distinct from `AdminModule`, which serves `/admin/doctors/*` to reviewers.
/// The two touch the same collection and are deliberately separate modules:
/// they authenticate under different secrets, and they are allowed to see
/// different things. This one registers `doctor_bank_accounts` because a doctor
/// submits their own payout details; the admin module registers no such model,
/// so no reviewer route can read them.
@Module({
  imports: [
    AppAuthModule,
    DocumentsModule,
    MongooseModule.forFeature([
      { name: Doctor.name, schema: DoctorSchema },
      { name: DoctorBankAccount.name, schema: DoctorBankAccountSchema },
      { name: VerificationEvent.name, schema: VerificationEventSchema },
      // The dashboard's numbers are today's consultation rows, not a stored
      // counter — see `DoctorsService.dashboard`.
      { name: Consultation.name, schema: ConsultationSchema },
      // Only for a reviewer's photo and a patient's details, both guarded on
      // the pair having actually consulted — see
      // `DoctorPracticeService.openPatientPhoto`.
      { name: Patient.name, schema: PatientSchema },
    ]),
  ],
  // Order matters. `DoctorsController` owns `/doctors/me/*` and
  // `/doctors/applications/:id`; the directory owns `/doctors/:id`. Express
  // matches in registration order, so the specific routes have to be registered
  // before the one with a wildcard segment. `DoctorPracticeController` sits
  // between them: it owns the rest of `/doctors/me/*`, so it too has to be
  // ahead of the directory.
  controllers: [
    DoctorsController,
    DoctorPracticeController,
    DoctorDirectoryController,
  ],
  providers: [DoctorsService, DoctorPracticeService],
})
export class DoctorsModule {}
