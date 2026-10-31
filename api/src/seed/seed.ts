import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';
import { getModelToken } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';

import { AdminUser } from '@/database/schemas/admin-user.schema';
import { Doctor, type DocumentType } from '@/database/schemas/doctor.schema';
import { User } from '@/database/schemas/user.schema';
import { VerificationEvent } from '@/database/schemas/verification-event.schema';
import { AdminAuthService } from '@/admin/auth/admin-auth.service';
import { toE164 } from '@/admin/auth/sms.service';

import { SeedModule } from './seed.module';

/// Puts a usable dataset into the `consultation` database.
///
/// Idempotent: run it as often as you like. Every write is keyed on something
/// stable — the admin's email, a doctor's phone number — so a second run updates
/// rather than duplicating. It never deletes anything it did not create.
///
///   npm run build && npm run seed
///
/// Override the administrator with ADMIN_EMAIL / ADMIN_PASSWORD. The defaults
/// match the console's fake backend so the login you already know keeps working
/// when you flip it to `live`.
const DAY = 86_400_000;
const HOUR = 3_600_000;

const ago = (ms: number) => new Date(Date.now() - ms);

interface SeedDocument {
  type: DocumentType;
  fileName: string;
  sizeBytes: number;
  decision?: 'accepted' | 'rejected';
  note?: string;
  /// What the doctor called it, on a certificate they added to their own
  /// profile. The registration's own paperwork has none — its type is its name.
  title?: string;
}

interface SeedDoctor {
  phone: string;
  fullName: string;
  email: string;
  status: 'under_review' | 'changes_requested' | 'approved' | 'rejected';
  submittedMsAgo: number;
  reviewedMsAgo?: number;
  medicalDegree: string;
  registrationNumber: string;
  specialty: string;
  state: string;
  city: string;
  yearsOfExperience: number;
  verifiedFields: string[];
  rejectionReason?: string;
  documents: SeedDocument[];
}

const DOCTORS: SeedDoctor[] = [
  {
    // Nothing reviewed — shows every blocker at once.
    phone: '+919876543210',
    fullName: 'Dr. Sarah Jenkins',
    email: 'sarah.jenkins@example.com',
    status: 'under_review',
    submittedMsAgo: 4 * DAY + 3 * HOUR,
    medicalDegree: 'MD - General Medicine',
    registrationNumber: 'REG-9920-A',
    specialty: 'Internal Medicine',
    state: 'Maharashtra',
    city: 'Mumbai',
    yearsOfExperience: 8,
    verifiedFields: ['fullName', 'medicalDegree', 'registrationNumber'],
    documents: [
      { type: 'degree', fileName: 'md-general-medicine.pdf', sizeBytes: 1_482_112 },
      { type: 'registration', fileName: 'mmc-registration.pdf', sizeBytes: 730_112 },
      { type: 'id_proof', fileName: 'aadhaar-front.jpg', sizeBytes: 412_000 },
      { type: 'photo', fileName: 'headshot.jpg', sizeBytes: 220_400 },
    ],
  },
  {
    // Part-reviewed — one accepted, two waiting.
    phone: '+919123456789',
    fullName: 'Dr. Vinay Kumar',
    email: 'vinay.kumar@example.com',
    status: 'under_review',
    submittedMsAgo: 2 * DAY + 6 * HOUR,
    medicalDegree: 'MD - Cardiology',
    registrationNumber: 'REG-4471-C',
    specialty: 'Cardiology',
    state: 'Karnataka',
    city: 'Bengaluru',
    yearsOfExperience: 15,
    verifiedFields: ['fullName', 'medicalDegree'],
    documents: [
      {
        type: 'degree',
        fileName: 'md-cardiology.pdf',
        sizeBytes: 2_140_000,
        decision: 'accepted',
      },
      { type: 'registration', fileName: 'kmc-registration.pdf', sizeBytes: 690_000 },
      { type: 'id_proof', fileName: 'pan-card.jpg', sizeBytes: 318_000 },
    ],
  },
  {
    // Every required document accepted — the state where approve is available.
    phone: '+919988011223',
    fullName: 'Dr. Ananya Rao',
    email: 'ananya.rao@example.com',
    status: 'under_review',
    submittedMsAgo: DAY + 2 * HOUR,
    medicalDegree: 'MBBS',
    registrationNumber: 'REG-2210-K',
    specialty: 'Paediatrics',
    state: 'Telangana',
    city: 'Hyderabad',
    yearsOfExperience: 6,
    verifiedFields: ['fullName', 'medicalDegree', 'registrationNumber', 'specialty'],
    documents: [
      { type: 'degree', fileName: 'mbbs-certificate.pdf', sizeBytes: 1_120_000, decision: 'accepted' },
      { type: 'registration', fileName: 'tsmc-registration.pdf', sizeBytes: 640_000, decision: 'accepted' },
      {
        type: 'id_proof',
        fileName: 'passport.jpg',
        sizeBytes: 502_000,
        decision: 'accepted',
        note: 'Matches the name on the degree certificate.',
      },
      { type: 'photo', fileName: 'profile.jpg', sizeBytes: 180_000 },
    ],
  },
  {
    // No government ID at all — a missing document reads differently from an
    // unreviewed one, and both blockers should be visible.
    phone: '+919000022334',
    fullName: 'Dr. Imran Sheikh',
    email: 'imran.sheikh@example.com',
    status: 'under_review',
    submittedMsAgo: 9 * HOUR,
    medicalDegree: 'MS - General Surgery',
    registrationNumber: 'REG-7788-D',
    specialty: 'General Surgery',
    state: 'Delhi',
    city: 'New Delhi',
    yearsOfExperience: 12,
    verifiedFields: ['fullName'],
    documents: [
      { type: 'degree', fileName: 'ms-general-surgery.pdf', sizeBytes: 1_760_000 },
      { type: 'registration', fileName: 'dmc-registration.pdf', sizeBytes: 705_000 },
    ],
  },
  {
    phone: '+919777755443',
    fullName: 'Dr. Meera Nair',
    email: 'meera.nair@example.com',
    status: 'changes_requested',
    submittedMsAgo: 6 * DAY,
    reviewedMsAgo: 5 * DAY,
    medicalDegree: 'MD - Dermatology',
    registrationNumber: 'REG-5512-M',
    specialty: 'Dermatology',
    state: 'Kerala',
    city: 'Kochi',
    yearsOfExperience: 9,
    verifiedFields: ['fullName', 'medicalDegree'],
    rejectionReason:
      'The council registration scan is cut off at the bottom — please re-upload the full page.',
    documents: [
      { type: 'degree', fileName: 'md-dermatology.pdf', sizeBytes: 1_310_000, decision: 'accepted' },
      {
        type: 'registration',
        fileName: 'kmc-registration-partial.jpg',
        sizeBytes: 288_000,
        decision: 'rejected',
        note: 'The bottom of the page is missing, including the registration date.',
      },
      { type: 'id_proof', fileName: 'voter-id.jpg', sizeBytes: 366_000, decision: 'accepted' },
    ],
  },
  {
    phone: '+919333377889',
    fullName: 'Dr. Rohit Verma',
    email: 'rohit.verma@example.com',
    status: 'approved',
    submittedMsAgo: 11 * DAY,
    reviewedMsAgo: 3 * DAY,
    medicalDegree: 'MD - Neurology',
    registrationNumber: 'REG-3301-N',
    specialty: 'Neurology',
    state: 'Maharashtra',
    city: 'Pune',
    yearsOfExperience: 18,
    verifiedFields: ['fullName', 'medicalDegree', 'registrationNumber', 'specialty'],
    documents: [
      { type: 'degree', fileName: 'md-neurology.pdf', sizeBytes: 1_900_000, decision: 'accepted' },
      { type: 'registration', fileName: 'mmc-registration.pdf', sizeBytes: 712_000, decision: 'accepted' },
      { type: 'id_proof', fileName: 'aadhaar.jpg', sizeBytes: 401_000, decision: 'accepted' },
      // Added to an **approved** profile, and waiting. The only kind of
      // document that arrives after a decision, and the reason the console
      // has a certificate queue of its own: the registration queue is
      // filtered on application status and would never show this one.
      {
        type: 'certificate',
        title: 'Fellowship in Epilepsy and Clinical Neurophysiology',
        fileName: 'fellowship-epilepsy.pdf',
        sizeBytes: 640_000,
      },
    ],
  },
  {
    phone: '+919666612345',
    fullName: 'Dr. Kavita Desai',
    email: 'kavita.desai@example.com',
    status: 'rejected',
    submittedMsAgo: 14 * DAY,
    reviewedMsAgo: 4 * DAY,
    medicalDegree: 'MBBS',
    registrationNumber: 'REG-1188-X',
    specialty: 'General Practice',
    state: 'Gujarat',
    city: 'Ahmedabad',
    yearsOfExperience: 4,
    verifiedFields: [],
    rejectionReason:
      'The registration number could not be found on the state council register. Please confirm the number and re-apply.',
    documents: [
      { type: 'degree', fileName: 'mbbs.pdf', sizeBytes: 990_000, decision: 'accepted' },
      {
        type: 'registration',
        fileName: 'registration.pdf',
        sizeBytes: 540_000,
        decision: 'rejected',
        note: 'Number does not appear on the Gujarat Medical Council register.',
      },
      { type: 'id_proof', fileName: 'driving-licence.jpg', sizeBytes: 340_000, decision: 'accepted' },
    ],
  },
];

async function main() {
  const context = await NestFactory.createApplicationContext(SeedModule, {
    logger: ['warn', 'error'],
  });

  const users = context.get<Model<User>>(getModelToken(User.name));
  const admins = context.get<Model<AdminUser>>(getModelToken(AdminUser.name));
  const doctors = context.get<Model<Doctor>>(getModelToken(Doctor.name));
  const events = context.get<Model<VerificationEvent>>(getModelToken(VerificationEvent.name));

  // --- Administrator -------------------------------------------------------
  const email = (process.env.ADMIN_EMAIL ?? 'admin@teleconsult.local').toLowerCase();
  const password = process.env.ADMIN_PASSWORD ?? 'review-me-1234';
  const passwordHash = await AdminAuthService.hashPassword(password);

  // The number the phone sign-in accepts. Nobody can reach the console from a
  // handset unless that handset's number is written onto an administrator here
  // — receiving an SMS proves control of a number, it does not grant a role.
  const phone = process.env.ADMIN_PHONE ? toE164(process.env.ADMIN_PHONE) : null;

  if (process.env.ADMIN_PHONE && !phone) {
    throw new Error(
      `ADMIN_PHONE="${process.env.ADMIN_PHONE}" is not a 10-digit Indian mobile number.`,
    );
  }

  const admin = await admins.findOneAndUpdate(
    { email },
    {
      $set: {
        passwordHash,
        fullName: process.env.ADMIN_FULL_NAME ?? 'admin',
        role: 'owner',
        isActive: true,
        phone,
      },
      $setOnInsert: { email },
    },
    { upsert: true, new: true },
  );

  console.log(`admin  ${email}  (password ${password})`);
  console.log(`       phone ${phone ?? 'not set — email sign-in only'}`);

  // --- Doctors -------------------------------------------------------------
  let created = 0;
  let updated = 0;

  for (const seed of DOCTORS) {
    const user = await users.findOneAndUpdate(
      { phone: seed.phone },
      { $set: { role: 'doctor' }, $setOnInsert: { phone: seed.phone } },
      { upsert: true, new: true },
    );

    const submittedAt = ago(seed.submittedMsAgo);
    const reviewedAt = seed.reviewedMsAgo ? ago(seed.reviewedMsAgo) : null;
    const decided = seed.status !== 'under_review';

    const documents = seed.documents.map((document) => ({
      type: document.type,
      title: document.title ?? null,
      // The key layout a real upload would use: one folder per doctor.
      storageKey: `doctors/${user.id}/${document.fileName}`,
      fileName: document.fileName,
      sizeBytes: document.sizeBytes,
      mimeType: document.fileName.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg',
      source: document.fileName.endsWith('.pdf') ? 'gallery' : 'scan',
      uploadedAt: submittedAt,
      review: document.decision
        ? {
            decision: document.decision,
            note: document.note ?? null,
            reviewedBy: admin._id,
            reviewedByName: admin.fullName,
            reviewedAt: reviewedAt ?? ago(seed.submittedMsAgo - HOUR),
          }
        : { decision: 'pending', note: null, reviewedBy: null, reviewedByName: null, reviewedAt: null },
    }));

    const existing = await doctors.findOne({ userId: user._id });

    const doctor =
      existing ??
      new doctors({
        userId: user._id,
      });

    doctor.set({
      userId: user._id,
      fullName: seed.fullName,
      phone: seed.phone,
      email: seed.email,
      medicalDegree: seed.medicalDegree,
      registrationNumber: seed.registrationNumber,
      specialty: seed.specialty,
      state: seed.state,
      city: seed.city,
      yearsOfExperience: seed.yearsOfExperience,
      verifiedFields: seed.verifiedFields,
      documents,
      verification: {
        status: seed.status,
        submittedAt,
        reviewedAt,
        reviewedBy: decided ? admin._id : null,
        reviewedByName: decided ? admin.fullName : null,
        rejectionReason: seed.rejectionReason ?? null,
      },
    });

    await doctor.save();
    existing ? (updated += 1) : (created += 1);

    // One `submitted` event per application, so the audit trail is not empty.
    // Keyed on the pair so re-running does not stack duplicates.
    await events.findOneAndUpdate(
      { doctorId: doctor._id, action: 'submitted' },
      {
        $setOnInsert: {
          doctorId: doctor._id,
          doctorName: seed.fullName,
          action: 'submitted',
          actorId: null,
          actorName: null,
          documentType: null,
          note: null,
          at: submittedAt,
        },
      },
      { upsert: true },
    );
  }

  console.log(`doctors  ${created} created, ${updated} updated`);

  const counts = await doctors.aggregate([
    { $group: { _id: '$verification.status', n: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ]);
  console.log('by status', counts.map((row) => `${row._id}=${row.n}`).join(' '));

  await context.close();
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
