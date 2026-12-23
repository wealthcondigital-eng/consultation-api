import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';

import {
  decryptNullable,
  decryptText,
  encryptNullable,
  encryptText,
} from '@/common/crypto/data-cipher';
import type { CurrentAppUser } from '@/common/auth/app-jwt.guard';
import { startOfToday } from '@/consultations/consultations.service';
import {
  Consultation,
  FINISHED_STATUSES,
  UPCOMING_STATUSES,
  type ConsultationDoc,
} from '@/database/schemas/consultation.schema';
import {
  DoctorBankAccount,
  type DoctorBankAccountDoc,
} from '@/database/schemas/doctor-bank-account.schema';
import {
  Doctor,
  type DoctorDoc,
  type DoctorDocument,
} from '@/database/schemas/doctor.schema';
import { Patient, type PatientDoc } from '@/database/schemas/patient.schema';
import {
  DocumentStorageService,
  type StoredDocument,
} from '@/documents/document-storage.service';

import type { UploadedDocument } from './doctors.service';
import type { SaveBankAccountDto } from './dto/save-bank-account.dto';
import type { UpdateDoctorProfileDto } from './dto/update-doctor-profile.dto';
import type { UpdateDoctorSettingsDto } from './dto/update-doctor-settings.dto';

/// One uploaded file, as multer hands it over. The same four-field structural
/// type `DoctorsService` declares, for the same reason.
export interface UploadedPhoto {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

/// One person this doctor has consulted, and how often.
///
/// Keyed on the patient's **user** id rather than their patient-profile id,
/// because a consultation is filed against the account and a patient can
/// consult before finishing their profile.
export interface DoctorPatientJson {
  id: string;
  name: string;
  consultations: number;
  lastConsultedAt: string;
  lastMode: string;
  /// What this patient has been charged by this doctor, in whole rupees, over
  /// completed consultations. The doctor's own billing history with them.
  billed: number;
}

/// One completed consultation, as a line on the earnings ledger.
export interface EarningsEntryJson {
  id: string;
  patientName: string;
  mode: string;
  endedAt: string;
  durationSeconds: number;
  fee: number;
}

/// One bar on the earnings chart.
export interface EarningsBucketJson {
  /// `2026-09-11` for a day, `2026-09` for a month. A key, not a label: how it
  /// reads is the app's decision, and the app already formats dates.
  key: string;
  gross: number;
  consultations: number;
}

export interface DoctorEarningsJson {
  period: EarningsPeriod;
  since: string;
  /// What patients were charged, in whole rupees, over completed consultations
  /// in the period.
  ///
  /// **Gross only.** The platform's commission is deliberately not deducted
  /// here: no rate is configured anywhere in this project, and a number
  /// invented in a service is a number a doctor would plan against and then be
  /// paid less than. When finance sets a rate it belongs in configuration
  /// alongside the SMS and TURN credentials, and a `net` field lands with it.
  gross: number;
  consultations: number;
  /// Rounded to the rupee. Zero when there were none, rather than NaN.
  averageFee: number;
  /// Consultations that have not been paid out because they have not finished:
  /// still ringing, accepted or in the room. Shown so a doctor mid-shift does
  /// not read today's figure as their whole day.
  inFlight: number;
  buckets: EarningsBucketJson[];
  entries: EarningsEntryJson[];
}

/// Where a doctor is paid, as they are shown it back.
///
/// The account number comes back **masked**. A payout destination is worth
/// confirming and not worth re-reading in full: a screenshot of a settings
/// screen should not carry a whole account number, and the doctor already
/// knows their own. Re-entering it is how it changes.
export interface DoctorBankAccountJson {
  isSet: boolean;
  bankName: string | null;
  accountHolderName: string | null;
  accountNumberMasked: string | null;
  routingCode: string | null;
  upiId: string | null;
}

/// One document backing a registration, as the doctor sees their own.
///
/// Carries no URL, and that is not the same as carrying no way in: the bytes
/// are at `GET /doctors/me/documents/:id/file`, behind the same bearer token as
/// this list. A link in the payload would be a link that outlives the request
/// it was minted for, which is how document URLs leak.
export interface DoctorDocumentJson {
  id: string;
  type: string;
  /// What the doctor called it, on anything they added themselves. Null on the
  /// registration's own paperwork, whose type is its name.
  title: string | null;
  fileName: string;
  sizeBytes: number;
  mimeType: string;
  uploadedAt: string;
  decision: string;
  note: string | null;
  reviewedAt: string | null;
}

/// One review, as the **doctor who was reviewed** reads it.
///
/// Deliberately not `DoctorReviewJson`, which is the directory's shape and
/// names nobody: a patient browsing doctors has no business learning who else
/// consulted them. This is the other side of the same rows, and the doctor was
/// there — they already know who they saw, and a wall of "Verified patient"
/// tells them nothing about which consultation went wrong.
///
/// The exception is an anonymous consultation. Those stay anonymous **here
/// too**, because the patient's agreement was with the platform and not with
/// the directory: naming them to the doctor afterwards would be the disclosure
/// the whole feature exists to prevent.
export interface PracticeReviewJson {
  id: string;
  rating: number;
  comment: string;
  authorName: string;
  isAnonymous: boolean;
  /// The path the doctor can fetch the reviewer's photo from, or null when
  /// there is none — and always null on an anonymous review, where a face is
  /// as identifying as a name.
  photoUrl: string | null;
  mode: string;
  createdAt: string;
}

export interface DoctorSettingsJson {
  newConsultations: boolean;
  chatMessages: boolean;
  payouts: boolean;
  platformUpdates: boolean;
}

/// One consultation on the doctor's own history list.
///
/// Wider than the dashboard's `appointments`, which carries only what is live
/// and only what a join needs. This one is the record afterwards: what it was
/// worth, how long it ran, and what the patient made of it.
export interface DoctorAppointmentJson {
  id: string;
  patientName: string;
  patientId: string | null;
  mode: string;
  status: string;
  isAnonymous: boolean;
  /// `instant` or `scheduled`. What the list groups by, so a booking three days
  /// out does not sit between two calls that have already happened.
  kind: string;
  /// The booked time on an appointment, null on an instant consultation.
  scheduledAt: string | null;
  /// What the patient wrote when they asked. Shown on the card, because it is
  /// what the doctor is about to talk about.
  concern: string | null;
  requestedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  durationSeconds: number;
  fee: number | null;
  rating: number | null;
  /// Only while it could still be joined, for the same reason the patient's
  /// list withholds it otherwise: a finished consultation carrying a room is a
  /// room somebody could walk back into.
  channelId: string | null;
}

export type EarningsPeriod = 'today' | 'week' | 'month' | 'all';

/// Which slice of the history the appointment list is asking for. The same
/// three words the patient's list uses, so one control serves both screens.
export type DoctorAppointmentFilter = 'all' | 'upcoming' | 'past';

/// Everything a doctor manages about their practice, other than registering.
///
/// A second service beside `DoctorsService` rather than more methods on it.
/// That one is the registration and the review — it owns `submit`, the
/// application reads and the dashboard, and it is already 800 lines of one
/// subject. This one is the settings a doctor changes *after* they are
/// approved: how to reach them, who they have seen, what they have earned,
/// where it is paid. The two share the collection and nothing else.
@Injectable()
export class DoctorPracticeService {
  private readonly logger = new Logger(DoctorPracticeService.name);

  /// Where the app fetches a doctor's own avatar from. One fixed path, because
  /// the route is `/me`.
  static readonly photoPath = '/doctors/me/photo';

  /// How many certificates one doctor may add to their profile.
  static readonly maxCertificates = 12;

  constructor(
    @InjectModel(Doctor.name) private readonly doctors: Model<DoctorDoc>,
    @InjectModel(DoctorBankAccount.name)
    private readonly bankAccounts: Model<DoctorBankAccountDoc>,
    @InjectModel(Consultation.name)
    private readonly consultations: Model<ConsultationDoc>,
    // Only for the photo on a review and in a patient's details — the doctor
    // reads their own consultation rows for everything else.
    @InjectModel(Patient.name)
    private readonly patientRecords: Model<PatientDoc>,
    private readonly storage: DocumentStorageService,
  ) {}

  // --- Profile ---------------------------------------------------------------

  /// The fields a doctor may change themselves.
  ///
  /// Not the registration number, the degree or the specialty — see
  /// `UpdateDoctorProfileDto`, which is where the reasoning lives. Only what
  /// arrived is written, so a screen editing one row need not resend the rest.
  async updateProfile(
    user: CurrentAppUser,
    dto: UpdateDoctorProfileDto,
  ): Promise<DoctorDoc> {
    const doctor = await this.required(user);

    if (dto.fullName !== undefined) doctor.fullName = dto.fullName.trim();

    if (dto.email !== undefined) {
      doctor.email = dto.email?.trim() ? dto.email.trim().toLowerCase() : null;
    }
    if (dto.state !== undefined) {
      doctor.state = dto.state?.trim() ? dto.state.trim() : null;
    }
    if (dto.city !== undefined) {
      doctor.city = dto.city?.trim() ? dto.city.trim() : null;
    }
    if (dto.yearsOfExperience !== undefined) {
      doctor.yearsOfExperience = dto.yearsOfExperience;
    }
    if (dto.bio !== undefined) {
      doctor.bio = dto.bio?.trim() ? dto.bio.trim() : null;
    }
    if (dto.languages !== undefined) {
      doctor.languages = uniqueTrimmed(dto.languages);
    }

    await doctor.save();

    this.logger.log(`doctor profile updated by user ${user.id}`);

    return doctor;
  }

  // --- Photo -----------------------------------------------------------------

  async savePhoto(
    user: CurrentAppUser,
    file: UploadedPhoto | undefined,
  ): Promise<{ photoUrl: string }> {
    if (!file) {
      throw new BadRequestException({
        code: 'file_missing',
        message: 'Choose a photo and try again.',
      });
    }

    const doctor = await this.required(user);

    const key = await this.storage.store({
      ownerId: user.id,
      fileName: file.originalname,
      mimeType: file.mimetype,
      bytes: file.buffer,
      folder: 'avatars',
      imagesOnly: true,
    });

    const previous = doctor.photoStorageKey;

    doctor.photoStorageKey = key;
    await doctor.save();

    // After the save. Deleting first would leave a doctor with no photo if the
    // save then failed, and an avatar is replaced rather than versioned.
    if (previous && previous !== key) await this.storage.remove(previous);

    this.logger.log(`avatar stored for doctor ${doctor.id}`);

    return { photoUrl: DoctorPracticeService.photoPath };
  }

  async openPhoto(user: CurrentAppUser): Promise<StoredDocument | null> {
    const doctor = await this.doctors.findOne({ userId: user.objectId }).exec();

    const key = doctor?.photoStorageKey;
    if (!key) return null;

    return this.storage.open(key);
  }

  async removePhoto(user: CurrentAppUser): Promise<{ photoUrl: null }> {
    const doctor = await this.required(user);

    const key = doctor.photoStorageKey;

    doctor.photoStorageKey = null;
    await doctor.save();

    if (key) await this.storage.remove(key);

    return { photoUrl: null };
  }

  // --- Patients --------------------------------------------------------------

  /// Who this doctor has consulted, most recent first.
  ///
  /// **Anonymous consultations are excluded**, and that is the whole reason
  /// this is not a plain group-by. Grouping on the patient's user id would put
  /// two anonymous calls from the same person on one row, which tells the
  /// doctor those two aliases are one patient — the exact thing an anonymous
  /// consultation promises not to say. They stay visible individually on the
  /// appointment list, under the alias, which is what the patient agreed to.
  ///
  /// Only consultations that actually happened count. A request that expired
  /// with nobody answering is not a patient this doctor has seen.
  async patients(
    user: CurrentAppUser,
    search?: string,
    limit = 50,
  ): Promise<DoctorPatientJson[]> {
    const doctor = await this.required(user);

    const rows = await this.consultations
      .find({
        doctorId: doctor._id,
        isAnonymous: false,
        status: { $in: ['completed', 'in_progress'] },
      })
      .sort({ requestedAt: -1 })
      .exec();

    // Grouped in memory rather than by an aggregation pipeline. The set is one
    // doctor's own consultations — hundreds, not millions — and the grouping
    // needs the anonymity rule above applied first, which is a filter the
    // pipeline would have to carry anyway.
    const byPatient = new Map<string, DoctorPatientJson>();

    for (const row of rows) {
      const key = String(row.patientUserId);
      const existing = byPatient.get(key);

      if (existing) {
        existing.consultations += 1;
        existing.billed += row.status === 'completed' ? (row.fee ?? 0) : 0;
        continue;
      }

      byPatient.set(key, {
        id: key,
        name: row.patientName || 'Patient',
        consultations: 1,
        // The rows are sorted newest first, so the first one seen for a patient
        // is their most recent — no comparison needed.
        lastConsultedAt: row.requestedAt.toISOString(),
        lastMode: row.mode,
        billed: row.status === 'completed' ? (row.fee ?? 0) : 0,
      });
    }

    const needle = search?.trim().toLowerCase();

    return [...byPatient.values()]
      .filter(
        (patient) => !needle || patient.name.toLowerCase().includes(needle),
      )
      .slice(0, Math.min(Math.max(limit, 1), 200));
  }

  /// One patient's consultation history with **this** doctor.
  ///
  /// Scoped to the pair, not to the patient: a doctor is entitled to see the
  /// consultations they conducted, and nothing about the ones they did not.
  async patientHistory(
    user: CurrentAppUser,
    patientUserId: string,
  ): Promise<{ patient: DoctorPatientJson; entries: EarningsEntryJson[] }> {
    if (!Types.ObjectId.isValid(patientUserId)) throw this.patientNotFound();

    const doctor = await this.required(user);

    const rows = await this.consultations
      .find({
        doctorId: doctor._id,
        patientUserId: new Types.ObjectId(patientUserId),
        isAnonymous: false,
      })
      .sort({ requestedAt: -1 })
      .exec();

    if (rows.length === 0) throw this.patientNotFound();

    const completed = rows.filter((row) => row.status === 'completed');

    return {
      patient: {
        id: patientUserId,
        name: rows[0].patientName || 'Patient',
        consultations: rows.length,
        lastConsultedAt: rows[0].requestedAt.toISOString(),
        lastMode: rows[0].mode,
        billed: completed.reduce((total, row) => total + (row.fee ?? 0), 0),
      },
      entries: completed.map((row) => toEarningsEntry(row)),
    };
  }

  // --- Earnings --------------------------------------------------------------

  /// What the doctor has been paid for, over a period.
  ///
  /// Completed consultations only, at the fee snapshotted when the doctor
  /// accepted — not their current fee. A doctor who raises their price today
  /// has not raised the price of last week's calls, and an earnings screen that
  /// re-derived the amount would silently rewrite history every time.
  async earnings(
    user: CurrentAppUser,
    period: EarningsPeriod = 'month',
  ): Promise<DoctorEarningsJson> {
    const doctor = await this.required(user);
    const since = startOf(period);

    const [completed, inFlight] = await Promise.all([
      this.consultations
        .find({
          doctorId: doctor._id,
          status: 'completed',
          endedAt: { $gte: since },
        })
        .sort({ endedAt: -1 })
        .exec(),
      this.consultations
        .countDocuments({
          doctorId: doctor._id,
          status: { $in: ['ringing', 'accepted', 'in_progress'] },
        })
        .exec(),
    ]);

    const gross = completed.reduce((total, row) => total + (row.fee ?? 0), 0);

    return {
      period,
      since: since.toISOString(),
      gross,
      consultations: completed.length,
      averageFee:
        completed.length === 0 ? 0 : Math.round(gross / completed.length),
      inFlight,
      buckets: bucketsFor(completed, period),
      // Capped. The ledger is a screen a doctor scrolls, not an export, and a
      // doctor with four thousand consultations should not be sent all of them
      // to render fifty.
      entries: completed.slice(0, 100).map((row) => toEarningsEntry(row)),
    };
  }

  // --- Appointments ----------------------------------------------------------

  /// Every consultation this doctor has had, newest first.
  ///
  /// The dashboard shows only what is live, because that is what a doctor
  /// mid-shift needs; this is the record they look back over. Anonymous
  /// consultations **are** included, under the alias the patient chose — the
  /// promise was that the doctor cannot tell two of them apart, not that the
  /// consultation disappears from the doctor's own history.
  async appointments(
    user: CurrentAppUser,
    filter: DoctorAppointmentFilter = 'all',
    limit = 20,
  ): Promise<DoctorAppointmentJson[]> {
    const doctor = await this.required(user);

    const status = statusFilterFor(filter);

    // Upcoming reads forwards — the soonest first, which is the order a diary
    // is useful in. Past reads backwards, newest first, which is the order a
    // history is. Sorting both the same way is what put next month's booking at
    // the top of a list headed Upcoming.
    const rows = await this.consultations
      .find({
        doctorId: doctor._id,
        ...(status ? { status } : {}),
      })
      .sort(
        filter === 'upcoming'
          ? { scheduledAt: 1, requestedAt: 1 }
          : { requestedAt: -1 },
      )
      .limit(Math.min(Math.max(limit, 1), 100))
      .exec();

    return rows.map((row) => toAppointmentJson(row));
  }

  // --- Bank account ----------------------------------------------------------

  /// Where the doctor is paid, masked. Never 404: a doctor who has not given
  /// payout details is an expected state, and the screen's job is to ask.
  async bankAccount(user: CurrentAppUser): Promise<DoctorBankAccountJson> {
    const doctor = await this.required(user);

    const account = await this.bankAccounts
      .findOne({ doctorId: doctor._id })
      .exec();

    if (!account) {
      return {
        isSet: false,
        bankName: null,
        accountHolderName: null,
        accountNumberMasked: null,
        routingCode: null,
        upiId: null,
      };
    }

    return {
      isSet: true,
      // Encrypted at rest; see `data-cipher.ts`.
      bankName: decryptText(account.bankName),
      accountHolderName: decryptText(account.accountHolderName),
      accountNumberMasked: maskAccountNumber(decryptText(account.accountNumber)),
      routingCode: decryptText(account.routingCode),
      upiId: decryptNullable(account.upiId),
    };
  }

  /// Replaces the payout destination.
  ///
  /// An upsert, because a doctor who never filed one through onboarding still
  /// has to be able to add one — the screen is reachable from their profile,
  /// and a 404 there would strand them.
  // --- Reviews ---------------------------------------------------------------

  /// What patients wrote about this doctor, for the doctor themselves.
  ///
  /// Rated **and** written: a bare five stars is already in the average, and a
  /// page of empty rows buries the one review that says something.
  ///
  /// Named, unlike the directory's copy of the same rows — see
  /// [PracticeReviewJson] for why that difference is deliberate rather than an
  /// oversight in one of the two.
  async reviews(
    user: CurrentAppUser,
    limit: number,
  ): Promise<PracticeReviewJson[]> {
    const doctor = await this.required(user);

    const rows = await this.consultations
      .find({
        doctorId: doctor._id,
        rating: { $ne: null },
        feedback: { $nin: [null, ''] },
      })
      .sort({ endedAt: -1, requestedAt: -1 })
      .limit(Math.min(Math.max(limit, 1), 100))
      .exec();

    // One query for every reviewer's photo rather than one per row: a doctor
    // with fifty reviews is fifty round trips otherwise, and the answer is the
    // same set of patients.
    const named = rows.filter((row) => !row.isAnonymous);
    const withPhotos = new Set<string>(
      named.length === 0
        ? []
        : (
            await this.patientRecords
              .find({
                userId: { $in: named.map((row) => row.patientUserId) },
                photo_storage_key: { $nin: [null, ''] },
              })
              .select('userId')
              .lean()
              .exec()
          ).map((patient) => String(patient.userId)),
    );

    return rows.map((row) => {
      const patientId = String(row.patientUserId);

      return {
        id: row.id as string,
        rating: row.rating ?? 0,
        comment: row.feedback ?? '',
        authorName: row.isAnonymous
          ? 'Anonymous user'
          : row.patientName || 'Patient',
        isAnonymous: row.isAnonymous,
        photoUrl:
          !row.isAnonymous && withPhotos.has(patientId)
            ? `/doctors/me/patients/${patientId}/photo`
            : null,
        mode: row.mode,
        createdAt: (row.endedAt ?? row.requestedAt).toISOString(),
      };
    });
  }

  /// A patient's photo, for the doctor who has consulted them.
  ///
  /// Guarded on the consultation rather than on the role: being a doctor is not
  /// a licence to read any patient's photograph, and the pair having met is the
  /// only thing that makes this theirs to see. Anonymous consultations do not
  /// count towards that — a face identifies as surely as a name.
  async openPatientPhoto(
    user: CurrentAppUser,
    patientUserId: string,
  ): Promise<StoredDocument | null> {
    if (!Types.ObjectId.isValid(patientUserId)) throw this.patientNotFound();

    const doctor = await this.required(user);

    const consulted = await this.consultations
      .exists({
        doctorId: doctor._id,
        patientUserId: new Types.ObjectId(patientUserId),
        isAnonymous: false,
      })
      .exec();

    if (!consulted) throw this.patientNotFound();

    const patient = await this.patientRecords
      .findOne({ userId: new Types.ObjectId(patientUserId) })
      .exec();

    const key = patient?.photo_storage_key;
    if (!key) return null;

    return this.storage.open(key);
  }

  /// One of the doctor's own documents, as bytes.
  ///
  /// The credentials screen used to be able to say a certificate had been
  /// accepted without ever showing it back — so a doctor could not check which
  /// of two scans they had filed, and a reviewer's note about the wrong
  /// document was unanswerable.
  ///
  /// Scoped to `doctor.documents`, which is what keeps this from becoming a
  /// reader for the whole bucket: the id has to be one of theirs.
  async openDocument(
    user: CurrentAppUser,
    documentId: string,
  ): Promise<StoredDocument> {
    const doctor = await this.required(user);

    const document = doctor.documents.find(
      (candidate) =>
        String((candidate as unknown as { _id: unknown })._id) === documentId,
    );

    if (!document) throw this.documentNotFound();

    const stored = await this.storage.open(document.storageKey);

    // A record with no bytes behind it. Rare, and worth its own answer: "we
    // cannot find the file" is a different problem from "that is not your
    // document", and only one of them is the doctor's to fix.
    if (!stored) throw this.documentNotFound();

    return stored;
  }

  private documentNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'document_missing',
      message: 'That document is no longer on file.',
    });
  }

  async saveBankAccount(
    user: CurrentAppUser,
    dto: SaveBankAccountDto,
  ): Promise<DoctorBankAccountJson> {
    const doctor = await this.required(user);

    const upi = dto.upiId?.trim();

    await this.bankAccounts
      .findOneAndUpdate(
        { doctorId: doctor._id },
        {
          // Encrypted at rest; see `data-cipher.ts`.
          $set: {
            bankName: encryptText(dto.bankName.trim()),
            accountHolderName: encryptText(dto.accountHolderName.trim()),
            accountNumber: encryptText(dto.accountNumber.trim()),
            routingCode: encryptText(dto.routingCode.trim().toUpperCase()),
            upiId: encryptNullable(upi ? upi : null),
          },
        },
        { upsert: true },
      )
      .exec();

    // Logged without the number. A payout destination changing is worth an
    // audit line; the destination itself is not something to put in a log file.
    this.logger.log(`bank account saved by doctor ${doctor.id}`);

    return this.bankAccount(user);
  }

  // --- Documents -------------------------------------------------------------

  /// The paperwork behind this doctor's registration, and what review made of
  /// each piece.
  ///
  /// Newest first, so a resubmitted certificate is the one at the top.
  async documents(user: CurrentAppUser): Promise<DoctorDocumentJson[]> {
    const doctor = await this.required(user);

    return [...doctor.documents]
      .sort((a, b) => b.uploadedAt.getTime() - a.uploadedAt.getTime())
      .map((document) => toDocumentJson(document));
  }

  /// A certificate the doctor adds to their own profile after registration.
  ///
  /// **Appended, never replacing.** A fellowship does not supersede a diploma —
  /// that rule belongs to the registration's `degree` document, where a
  /// resubmission really does replace what a reviewer objected to. Here the
  /// list is the doctor's body of qualifications and every entry stands on its
  /// own.
  ///
  /// Lands as `pending` and shows on the doctor's own credentials screen as
  /// such. It reaches a patient only once a reviewer accepts it: the whole
  /// value of a verified profile is that nothing on it got there by being
  /// typed, so a title with no accepted document behind it is not shown.
  ///
  /// Filing one does **not** re-open the registration. An approved doctor
  /// adding a certificate is not asking to be approved again, and dropping
  /// them back into the queue would take them off the roster for a decision
  /// nobody was waiting on.
  async addCertificate(
    user: CurrentAppUser,
    title: string,
    file: UploadedDocument | undefined,
  ): Promise<DoctorDocumentJson> {
    const doctor = await this.required(user);

    if (!file) {
      throw new BadRequestException({
        code: 'file_missing',
        message: 'Attach the certificate and try again.',
      });
    }

    const named = title.trim();
    if (named.length < 3) {
      throw new BadRequestException({
        code: 'title_missing',
        message: 'Give the certificate a name patients will recognise.',
      });
    }

    // A cap on how many one doctor may file. Not a guess at how many
    // qualifications a person can hold, but a bound on what an unattended
    // upload loop can put in the review queue.
    const certificates = doctor.documents.filter(
      (document) => document.type === 'certificate',
    );

    if (certificates.length >= DoctorPracticeService.maxCertificates) {
      throw new BadRequestException({
        code: 'too_many_certificates',
        message:
          `You can add up to ${DoctorPracticeService.maxCertificates} ` +
          'certificates. Remove one before adding another.',
      });
    }

    const storageKey = await this.storage.store({
      ownerId: user.id,
      fileName: file.originalname,
      mimeType: file.mimetype,
      bytes: file.buffer,
    });

    // Read back off the stored file rather than trusted from the request, the
    // same rule the registration's certificate follows: a reviewer judging
    // whether a scan is legible should be told the size of the bytes on disk.
    const stored = await this.storage.stat(storageKey);

    doctor.documents.push({
      type: 'certificate',
      title: named,
      storageKey,
      fileName: file.originalname,
      sizeBytes: stored?.sizeBytes ?? file.size,
      mimeType: stored?.mimeType ?? file.mimetype,
      source: 'gallery',
      uploadedAt: stored?.uploadedAt ?? new Date(),
      review: {
        decision: 'pending',
        note: null,
        reviewedBy: null,
        reviewedByName: null,
        reviewedAt: null,
      },
    });

    await doctor.save();

    this.logger.log(`doctor ${doctor.id} added certificate "${named}"`);

    const added = doctor.documents[doctor.documents.length - 1];
    return toDocumentJson(added);
  }

  /// Withdraws a certificate the doctor added.
  ///
  /// Only their own additions: the registration's paperwork is what the
  /// approval rests on, and a doctor deleting the certificate a reviewer
  /// accepted would leave an approved account with nothing behind it.
  async removeCertificate(
    user: CurrentAppUser,
    documentId: string,
  ): Promise<void> {
    const doctor = await this.required(user);

    const document = doctor.documents.find(
      (candidate) =>
        String((candidate as unknown as { _id: unknown })._id) === documentId,
    );

    if (!document || document.type !== 'certificate') {
      throw new NotFoundException({
        code: 'document_missing',
        message: 'That certificate is no longer attached.',
      });
    }

    doctor.documents = doctor.documents.filter(
      (candidate) => candidate !== document,
    );
    await doctor.save();

    // Best effort, and after the record is saved. A file left in the bucket is
    // an orphan nobody can reach; a record still pointing at a deleted file is
    // a broken profile, so the order matters.
    await this.storage
      .remove(document.storageKey)
      .catch((error: unknown) =>
        this.logger.warn(`could not remove ${document.storageKey}: ${error}`),
      );

    this.logger.log(`doctor ${doctor.id} removed certificate ${documentId}`);
  }

  // --- Settings --------------------------------------------------------------

  async settings(user: CurrentAppUser): Promise<DoctorSettingsJson> {
    const doctor = await this.required(user);
    return toSettingsJson(doctor);
  }

  async updateSettings(
    user: CurrentAppUser,
    dto: UpdateDoctorSettingsDto,
  ): Promise<DoctorSettingsJson> {
    const doctor = await this.required(user);

    doctor.notifications ??= {
      newConsultations: true,
      chatMessages: true,
      payouts: true,
      platformUpdates: false,
    };

    const notifications = doctor.notifications;

    if (dto.newConsultations !== undefined) {
      notifications.newConsultations = dto.newConsultations;
    }
    if (dto.chatMessages !== undefined) {
      notifications.chatMessages = dto.chatMessages;
    }
    if (dto.payouts !== undefined) notifications.payouts = dto.payouts;
    if (dto.platformUpdates !== undefined) {
      notifications.platformUpdates = dto.platformUpdates;
    }

    // Mongoose does not notice a mutation inside a plain embedded object unless
    // it is told, and this one has no `_id` to track it by.
    doctor.markModified('notifications');
    await doctor.save();

    return toSettingsJson(doctor);
  }

  // --- Plumbing --------------------------------------------------------------

  /// The caller's own doctor record, created on first read if they have none.
  ///
  /// The same rule `DoctorsService.profileFor` follows, and for the same
  /// reason: every one of these screens is reachable from the doctor's profile,
  /// and answering 404 would strand a doctor on a screen with no way forward.
  /// The record it creates is a `draft`, which the console's queue filters out,
  /// so nothing reaches a reviewer until an application is actually filed.
  private async required(user: CurrentAppUser): Promise<DoctorDoc> {
    const existing = await this.doctors
      .findOne({ userId: user.objectId })
      .exec();

    if (existing) return withDefaults(existing);

    const doctor = new this.doctors({
      userId: user.objectId,
      phone: user.phone,
    });

    try {
      await doctor.save();
    } catch (error) {
      // Two requests from the same doctor arriving together — the unique index
      // on `userId` is what makes only one of them win. The loser reads back
      // the record the winner wrote rather than failing.
      if (
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: unknown }).code === 11000
      ) {
        const raced = await this.doctors
          .findOne({ userId: user.objectId })
          .exec();
        if (raced) return withDefaults(raced);
      }
      throw error;
    }

    this.logger.log(`doctor profile created for user ${user.id}`);

    return doctor;
  }

  private patientNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'patient_missing',
      message: 'You have not consulted that patient.',
    });
  }
}

/// Fills in the paths a record written before these fields existed does not
/// have. Cheap, idempotent, and only in memory — the save that follows persists
/// it. Without it, `doctor.notifications.payouts = …` against an absent
/// `notifications` throws.
function withDefaults(doctor: DoctorDoc): DoctorDoc {
  doctor.notifications ??= {
    newConsultations: true,
    chatMessages: true,
    payouts: true,
    platformUpdates: false,
  };
  doctor.languages ??= [];
  doctor.fees ??= { video: null, audio: null };
  doctor.rating ??= { average: 0, count: 0 };

  return doctor;
}

function toSettingsJson(doctor: DoctorDoc): DoctorSettingsJson {
  const notifications = doctor.notifications;

  return {
    newConsultations: notifications?.newConsultations ?? true,
    chatMessages: notifications?.chatMessages ?? true,
    payouts: notifications?.payouts ?? true,
    platformUpdates: notifications?.platformUpdates ?? false,
  };
}

function toDocumentJson(document: DoctorDocument): DoctorDocumentJson {
  return {
    // The embedded subdocument's own `_id`. The same identifier the console
    // uses to review one piece of paperwork, so a doctor reading a note and a
    // reviewer writing it are talking about the same document.
    id: String((document as unknown as { _id: unknown })._id),
    type: document.type,
    title: document.title ?? null,
    fileName: document.fileName,
    sizeBytes: document.sizeBytes,
    mimeType: document.mimeType,
    uploadedAt: document.uploadedAt.toISOString(),
    decision: document.review?.decision ?? 'pending',
    // The reviewer's note, which for a rejection is the only thing that tells
    // the doctor what to change. Their name is not sent — the decision is the
    // platform's, not an individual's, from the doctor's side of it.
    note: document.review?.note ?? null,
    reviewedAt: document.review?.reviewedAt?.toISOString() ?? null,
  };
}

function toAppointmentJson(
  consultation: ConsultationDoc,
): DoctorAppointmentJson {
  const isLive =
    consultation.status === 'ringing' ||
    consultation.status === 'accepted' ||
    consultation.status === 'in_progress';

  return {
    id: consultation.id as string,
    patientName: consultation.patientName || 'Patient',
    kind: consultation.scheduledAt ? 'scheduled' : 'instant',
    scheduledAt: consultation.scheduledAt?.toISOString() ?? null,
    concern: consultation.concern ?? null,
    // Withheld for an anonymous consultation. The id is what the roster links
    // on, and two rows carrying the same id would say those two aliases are one
    // person — which is the one thing anonymity here promises not to say.
    patientId: consultation.isAnonymous
      ? null
      : String(consultation.patientUserId),
    mode: consultation.mode,
    status: consultation.status,
    isAnonymous: consultation.isAnonymous,
    requestedAt: consultation.requestedAt.toISOString(),
    startedAt: consultation.startedAt?.toISOString() ?? null,
    endedAt: consultation.endedAt?.toISOString() ?? null,
    durationSeconds: durationOf(consultation),
    fee: consultation.fee,
    rating: consultation.rating,
    channelId: isLive ? consultation.channelId : null,
  };
}

/// Which statuses a filter selects, or undefined for everything.
function statusFilterFor(
  filter: DoctorAppointmentFilter,
): { $in: string[] } | undefined {
  switch (filter) {
    // Bookings included, which is the whole of what "upcoming" means to a
    // doctor looking at their week. The three live statuses alone answered
    // "who is on the line", and left a confirmed appointment off the one list
    // it belongs on.
    case 'upcoming':
      return { $in: [...UPCOMING_STATUSES] };
    case 'past':
      return { $in: [...FINISHED_STATUSES] };
    case 'all':
      return undefined;
  }
}

function toEarningsEntry(consultation: ConsultationDoc): EarningsEntryJson {
  return {
    id: consultation.id as string,
    patientName: consultation.isAnonymous
      ? 'Anonymous patient'
      : consultation.patientName || 'Patient',
    mode: consultation.mode,
    // Completed rows always have one. Falling back to the request time rather
    // than asserting, so a row left half-written by an older build renders as a
    // date instead of crashing the screen.
    endedAt: (consultation.endedAt ?? consultation.requestedAt).toISOString(),
    durationSeconds: durationOf(consultation),
    fee: consultation.fee ?? 0,
  };
}

/// `410123456789` → `•••• 6789`.
///
/// Four digits is enough to recognise your own account and not enough to pay
/// into it. The same convention a bank statement uses, which is what makes it
/// readable without explanation.
function maskAccountNumber(value: string): string {
  const digits = value.trim();
  if (digits.length <= 4) return digits;

  return `•••• ${digits.slice(-4)}`;
}

export function uniqueTrimmed(values: string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];

  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) continue;

    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;

    seen.add(key);
    kept.push(trimmed);
  }

  return kept;
}

/// Where a period starts, in the server's own timezone.
///
/// The same assumption `startOfToday` makes and for the same reason: "today" is
/// the doctor's day and the platform is one country wide. This becomes wrong the
/// moment it is not, and the fix then is a timezone on the doctor's record
/// rather than a different expression here.
function startOf(period: EarningsPeriod): Date {
  const today = startOfToday();

  switch (period) {
    case 'today':
      return today;
    case 'week':
      // The last seven days including today, not the calendar week. A doctor
      // checking on a Monday wants the week they just worked, not the six hours
      // since it started.
      return new Date(today.getTime() - 6 * 24 * 60 * 60 * 1000);
    case 'month':
      return new Date(today.getFullYear(), today.getMonth(), 1);
    case 'all':
      // Not `new Date(0)`. Mongo compares it fine, but the app renders `since`,
      // and "1 January 1970" on an earnings screen reads as a bug rather than
      // as "everything".
      return new Date(2020, 0, 1);
  }
}

/// The chart's bars: by day for a period measured in days, by month for one
/// measured in years.
///
/// Every bucket in range is emitted, including the empty ones. A chart that
/// skips a day with no consultations draws a doctor's quiet Tuesday as though
/// it never happened, and the shape of the week is the thing the chart is for.
function bucketsFor(
  rows: ConsultationDoc[],
  period: EarningsPeriod,
): EarningsBucketJson[] {
  const byKey = new Map<string, EarningsBucketJson>();

  const keyOf = (date: Date) =>
    period === 'all' ? monthKey(date) : dayKey(date);

  // Seed the range first, so gaps are zeroes rather than absences.
  if (period !== 'all') {
    const from = startOf(period);
    const today = startOfToday();

    for (
      let day = new Date(from);
      day.getTime() <= today.getTime();
      day = new Date(day.getTime() + 24 * 60 * 60 * 1000)
    ) {
      byKey.set(dayKey(day), { key: dayKey(day), gross: 0, consultations: 0 });
    }
  }

  for (const row of rows) {
    const key = keyOf(row.endedAt ?? row.requestedAt);
    const bucket = byKey.get(key) ?? { key, gross: 0, consultations: 0 };

    bucket.gross += row.fee ?? 0;
    bucket.consultations += 1;

    byKey.set(key, bucket);
  }

  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/// `2026-09-11`, in local time.
///
/// Built by hand rather than sliced off `toISOString`, which converts to UTC
/// first — a consultation that ended at 1 AM would land in the previous day's
/// bucket for anyone east of Greenwich, which is everyone here.
function dayKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');

  return `${date.getFullYear()}-${month}-${day}`;
}

function monthKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function durationOf(consultation: ConsultationDoc): number {
  // From when the call connected (see Consultation.connectedAt), falling
  // back to when it was opened for a call no phone reported connecting.
  const startedAt = (
    consultation.connectedAt ?? consultation.startedAt
  )?.getTime();
  if (!startedAt) return 0;

  const until = consultation.endedAt?.getTime() ?? Date.now();

  return Math.max(0, Math.floor((until - startedAt) / 1000));
}
