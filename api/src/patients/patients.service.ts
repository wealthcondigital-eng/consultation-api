import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import {
  decryptList,
  decryptNullable,
  encryptList,
  encryptNullable,
} from '@/common/crypto/data-cipher';
import type { CurrentAppUser } from '@/common/auth/app-jwt.guard';
import { toDoctorJson } from '@/consultations/consultations.service';
import {
  Consultation,
  FINISHED_STATUSES,
  LIVE_STATUSES,
  UPCOMING_STATUSES,
  type ConsultationDoc,
} from '@/database/schemas/consultation.schema';
import { DeviceToken, type DeviceTokenDoc } from '@/database/schemas/device-token.schema';
import { Doctor, type DoctorDoc } from '@/database/schemas/doctor.schema';
import {
  Notification,
  type NotificationDoc,
} from '@/database/schemas/notification.schema';
import { Payment, type PaymentDoc } from '@/database/schemas/payment.schema';
import { User, type UserDoc } from '@/database/schemas/user.schema';

import {
  Patient,
  type PatientDoc,
  type PatientReport,
} from '@/database/schemas/patient.schema';
import {
  DocumentStorageService,
  type StoredDocument,
} from '@/documents/document-storage.service';

import type { UploadedDocument } from '@/doctors/doctors.service';
import { RecordingsService } from '@/recordings/recordings.service';

import type { SaveMedicalHistoryDto } from './dto/save-medical-history.dto';
import type { SavePatientProfileDto } from './dto/save-patient-profile.dto';
import type { UpdatePatientDetailsDto } from './dto/update-patient-details.dto';
import type { UpdatePatientSettingsDto } from './dto/update-patient-settings.dto';

/// One uploaded file, as multer hands it over.
///
/// Structurally identical to the one `DoctorsService` declares, and declared
/// again rather than shared: `@types/multer` would be a types package whose
/// only use is this four-field shape.
export interface UploadedPhoto {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

/// The patient's own account of their health, as the app reads it.
///
/// snake_case, like the rest of this collection's wire shape — see `Patient`'s
/// class comment for why the patients collection alone is spelled that way.
export interface MedicalHistoryJson {
  conditions: string[];
  medications: string[];
  allergies: string[];
  surgeries: string[];
  notes: string | null;
  updated_at: string | null;
}

/// The wire shape the Flutter app reads in
/// `ApiProfileRemoteDataSource._toAccount`.
export interface PatientAccountJson {
  id: string;
  full_name: string;
  email: string | null;
  phone: string;
  date_of_birth: string | null;
  gender: string | null;
  blood_group: string | null;
  photo_url: string | null;

  /// Null when the patient has never filled any of it in, so the profile
  /// screen can offer to start a record rather than render four empty lists as
  /// though they were the answer.
  medical_history: MedicalHistoryJson | null;
}

/// One uploaded report, as the patient sees their own.
///
/// No URL on it. The bytes are at `/patients/me/reports/:id/file`, behind the
/// same bearer token as this list — a link in the payload is a link that
/// outlives the request it was minted for, and a lab result is exactly the sort
/// of thing that should not be reachable by anyone holding an old URL.
export interface PatientReportJson {
  id: string;
  title: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
}

export interface PatientSettingsJson {
  consultationReminders: boolean;
  chatMessages: boolean;
  promotions: boolean;
  emailUpdates: boolean;
}

/// One past or present consultation, as the patient's appointment list renders
/// it.
///
/// Deliberately not `ConsultationJson`. That shape carries `peerId`,
/// `isCaller` and the channel, which are the three things that make a *live*
/// call work; a finished consultation from last March does not need a WebRTC
/// room attached to it.
export interface PatientAppointmentJson {
  id: string;
  status: string;
  mode: string;
  doctorName: string;
  doctorSpeciality: string;
  doctorId: string | null;
  fee: number | null;
  /// `instant` or `scheduled`. The list separates the two, because "I need a
  /// doctor now" and "I have an appointment on Thursday" are different things
  /// to a patient.
  kind: string;
  /// The booked time on an appointment, null on an instant consultation.
  scheduledAt: string | null;
  /// What the patient wrote when they asked, carried back so the row can say
  /// what the consultation was about.
  concern: string | null;
  requestedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  durationSeconds: number;
  rating: number | null;
  isAnonymous: boolean;

  /// Only for one still in flight — the list's Rejoin button needs it, and a
  /// completed row must not carry a room anybody could still walk into.
  channelId: string | null;

  /// The receipt. `paid`, `failed`, `refunded`, `pending`, or null when no
  /// payment was ever attached (a free or pre-payment row).
  paymentStatus: 'paid' | 'failed' | 'refunded' | 'pending' | null;
  /// Razorpay's `pay_xxx`, the reference a bank statement shows.
  paymentId: string | null;
  paidAt: string | null;
  /// `upi`, `card`… as reported by the webhook.
  paymentMethod: string | null;
  /// Whole rupees given back, 0 when nothing was.
  refundedAmount: number;
  /// What was charged in total, platform fee included, in whole rupees.
  amountPaid: number | null;
  platformFee: number | null;
  doctorRegistrationNumber: string | null;
}

/// The patient's home screen, in one read.
///
/// The same idea as `DoctorDashboardJson`: the screen a patient opens most
/// should cost one request, not five. The numbers are aggregations over real
/// rows rather than stored counters, for the same reason the doctor's are — a
/// counter drifts the first time a consultation is corrected.
export interface PatientDashboardJson {
  patientName: string;
  firstName: string | null;
  photoUrl: string | null;

  /// False while onboarding is unfinished. The screen reads it to show the
  /// "finish your profile" prompt rather than inferring it from an empty name.
  profileComplete: boolean;

  stats: {
    consultations: number;
    doctorsSeen: number;

    /// Whole rupees, over completed consultations only. A cancelled call cost
    /// nothing and must not appear as spend.
    spend: number;

    /// How much of the record is filled in, 0-100. What the completeness ring
    /// on the profile card reads.
    profileCompleteness: number;
  };

  /// The consultation the patient is in the middle of, if any. Its presence is
  /// what puts a rejoin banner on the dashboard — a patient who backgrounded
  /// the app mid-call has no other way back in.
  active: PatientAppointmentJson | null;

  /// The eight most recent, newest first.
  recent: PatientAppointmentJson[];

  /// The specialities **this patient** has actually consulted, commonest first.
  ///
  /// Empty for a new account, and that is the point. The home screen used to
  /// open on a fixed row of four tiles labelled "Popular Specialities" that was
  /// the same for everybody and popular with nobody — a hard-coded list in the
  /// app that no patient's behaviour could change. What a patient has consulted
  /// is a real answer; a new patient has no answer yet, and a section with
  /// nothing honest to put in it should not be drawn.
  specialities: PatientSpecialityJson[];

  medicalHistory: MedicalHistoryJson | null;
}

/// One speciality a patient has consulted, and how often.
///
/// `id` is the doctor record's `specialty` verbatim, because that is what the
/// directory filters on — `GET /doctors?speciality=`. A prettier slug here
/// would have to be translated back on the way out, and the tile would quietly
/// return no doctors.
export interface PatientSpecialityJson {
  id: string;
  name: string;
  count: number;
}

/// Which slice of the history an appointment list is asking for.
export type AppointmentFilter = 'all' | 'upcoming' | 'past';

@Injectable()
export class PatientsService {
  private readonly logger = new Logger(PatientsService.name);

  /// Where the app fetches an avatar from.
  ///
  /// One fixed path, because the route is `/me`: there is deliberately no shape
  /// that could ask for another patient's photo, which is the guarantee the
  /// rest of this controller gives.
  static readonly photoPath = '/patients/me/photo';

  constructor(
    @InjectModel(Patient.name) private readonly patients: Model<PatientDoc>,
    @InjectModel(Consultation.name)
    private readonly consultations: Model<ConsultationDoc>,
    @InjectModel(Doctor.name) private readonly doctors: Model<DoctorDoc>,
    @InjectModel(Payment.name) private readonly payments: Model<PaymentDoc>,
    // The two below are only touched by `deleteAccount`. Erasing a person is
    // the one operation that has to reach outside this module's own record:
    // leaving the identity row behind would let the account sign straight back
    // in, and leaving a device token behind would ring a handset for somebody
    // who no longer exists.
    @InjectModel(User.name) private readonly users: Model<UserDoc>,
    @InjectModel(DeviceToken.name)
    private readonly devices: Model<DeviceTokenDoc>,
    // Also only for `deleteAccount`: the reminders name the doctor, the time
    // and the reason for the visit, so they go with the patient.
    @InjectModel(Notification.name)
    private readonly notifications: Model<NotificationDoc>,
    private readonly storage: DocumentStorageService,
    // Also only for `deleteAccount`: recordings of the patient's calls.
    private readonly recordings: RecordingsService,
  ) {}

  /// Erases the account. The number is free to sign up again at once.
  ///
  /// Play's data-deletion requirement and India's DPDP right to erasure are the
  /// same ask: the person goes, and what is left must not identify them.
  ///
  /// What goes: the patient record, the avatar bytes, the call recordings,
  /// every device token, and the identity row the session is issued against.
  /// What **stays** is the consultation rows, stripped of everything personal
  /// — the doctor's own clinical and billing record is not the patient's to
  /// delete, and a service that let one party erase the other's books would be
  /// unauditable. The rows keep a date, a mode, a duration and a fee; they lose
  /// the name, the reason for the consultation and the feedback.
  ///
  /// There is no hold afterwards: the number signs up again like any new one
  /// — code, profile, consent — whenever its owner wants. (A 24-hour hold
  /// existed until 2026-10-05 and was removed at the business's request.)
  ///
  /// `reinstateAfter` is still answered, as "now", because builds released
  /// with the hold read it to tell the person when they may come back.
  ///
  /// **One account can also be a doctor.** Then only the patient side goes —
  /// the patient record, its photo, reports and call recordings, and the
  /// patient-side notifications. The identity row and the device tokens stay, because they
  /// are the doctor's too: deleting them would sign a working doctor out of
  /// their practice and stop their phone ringing. `patientProfileOnly` says
  /// which of the two happened.
  async deleteAccount(user: CurrentAppUser): Promise<{
    deleted: true;
    reinstateAfter: string;
    patientProfileOnly: boolean;
  }> {
    const identity = await this.users.findById(user.objectId).exec();
    const reinstateAfter = new Date().toISOString();

    // Already gone — a retry after a response that never arrived. Answering
    // 404 would leave the app unable to finish a deletion that has in fact
    // happened, so this reports success for a state that is the requested one.
    if (!identity) {
      return { deleted: true, reinstateAfter, patientProfileOnly: false };
    }

    // Any doctor record at all, whatever its review status: a filed
    // application is a registration the person can still sign in to follow.
    const isAlsoDoctor =
      (await this.doctors.exists({ userId: user.objectId }).exec()) != null;

    const patient = await this.patients
      .findOne({ userId: user.objectId })
      .exec();

    if (patient?.photo_storage_key) {
      await this.storage.remove(patient.photo_storage_key);
    }
    for (const report of patient?.reports ?? []) {
      await this.storage.remove(report.storageKey);
    }

    // Recordings of the patient's consultations — rows, files and any parts of
    // an unfinished upload. Unlike the consultation rows below, a recording
    // cannot be stripped of what is personal: it *is* the patient's voice and
    // face, so it goes, and the doctor loses access along with it. Before the
    // dual-role branch, because it is patient-side data either way; recordings
    // where this user was the *doctor* are other patients' and are untouched.
    const recordings = await this.recordings.removeForPatient(user.objectId);
    if (recordings) {
      this.logger.log(`removed ${recordings} call recording(s) for user ${user.id}`);
    }

    await this.consultations
      .updateMany(
        { patientUserId: user.objectId },
        {
          $set: {
            patientName: 'Deleted account',
            isAnonymous: true,
            concern: null,
            feedback: null,
          },
        },
      )
      .exec();

    await this.patients.deleteOne({ userId: user.objectId }).exec();

    if (isAlsoDoctor) {
      // The doctor's own rows are theirs to keep.
      await this.notifications
        .deleteMany({ userId: user.objectId, role: 'patient' })
        .exec();

      this.logger.log(
        `patient profile deleted for user ${user.id}; doctor profile kept`,
      );

      return { deleted: true, reinstateAfter, patientProfileOnly: true };
    }

    await this.notifications.deleteMany({ userId: user.objectId }).exec();
    await this.devices.deleteMany({ userId: user.objectId }).exec();

    await this.users.deleteOne({ _id: user.objectId }).exec();

    this.logger.log('account deleted; the number may sign up again at once');

    return { deleted: true, reinstateAfter, patientProfileOnly: false };
  }

  /// Creates the record, or fills in one that already exists.
  ///
  /// An upsert rather than a create-once, because onboarding can be retried:
  /// a request that timed out after the write would otherwise leave the patient
  /// permanently unable to finish. Re-running it is harmless.
  async save(
    user: CurrentAppUser,
    dto: SavePatientProfileDto,
  ): Promise<PatientAccountJson> {
    const existing = await this.patients
      .findOne({ userId: user.objectId })
      .exec();

    const patient = existing ?? new this.patients({ userId: user.objectId });

    patient.full_name = dto.full_name.trim();
    patient.reported_age = dto.reported_age;
    patient.reported_age_at = new Date(dto.reported_age_at);
    // Kept when the app sends one. An older app sends only the age, which
    // must not wipe a date already on file.
    if (dto.date_of_birth) patient.date_of_birth = new Date(dto.date_of_birth);
    patient.gender = dto.gender ?? null;

    // Append-only. A second submission records the first consent, not this
    // one — the legal record is of when consent was actually given, and a
    // retry is not a new act of consenting.
    patient.data_processing_consent_at ??= new Date(
      dto.data_processing_consent_at,
    );
    patient.terms_accepted_at ??= new Date(dto.terms_accepted_at);

    await patient.save();

    this.logger.log(
      `patient profile ${existing ? 'updated' : 'created'} for user ${user.id}`,
    );

    return this.toJson(patient, user);
  }

  /// Null when onboarding never finished, which the app treats as "send them
  /// back to the complete-profile screen" rather than as an error.
  async account(user: CurrentAppUser): Promise<PatientAccountJson | null> {
    const patient = await this.patients
      .findOne({ userId: user.objectId })
      .exec();

    return patient ? this.toJson(patient, user) : null;
  }

  async update(
    user: CurrentAppUser,
    dto: UpdatePatientDetailsDto,
  ): Promise<PatientAccountJson> {
    const patient = await this.required(user);

    patient.full_name = dto.full_name.trim();

    // `undefined` means the client left the field out; `null` means it cleared
    // it. Only the second should erase what is stored.
    if (dto.email !== undefined) {
      patient.email = dto.email?.trim() ? dto.email.trim().toLowerCase() : null;
    }
    if (dto.date_of_birth !== undefined) {
      patient.date_of_birth = dto.date_of_birth
        ? new Date(`${dto.date_of_birth}T00:00:00.000Z`)
        : null;
    }
    if (dto.gender !== undefined) patient.gender = dto.gender ?? null;
    if (dto.blood_group !== undefined) {
      patient.blood_group = dto.blood_group ?? null;
    }

    await patient.save();

    return this.toJson(patient, user);
  }

  /// Existence only. Startup blocks on this while deciding which screen to
  /// open, so it stays a count rather than a document read.
  async exists(user: CurrentAppUser): Promise<boolean> {
    const count = await this.patients
      .countDocuments({ userId: user.objectId })
      .limit(1)
      .exec();

    return count > 0;
  }

  // --- Medical history ------------------------------------------------------

  /// What the patient has recorded about their own health.
  ///
  /// Empty lists rather than a 404 for a patient who has recorded nothing: the
  /// screen's job is to ask for the first time, and an error on it would read
  /// as a fault rather than as a blank form.
  async medicalHistory(user: CurrentAppUser): Promise<MedicalHistoryJson> {
    const patient = await this.required(user);

    return toMedicalHistoryJson(patient) ?? emptyMedicalHistory();
  }

  /// Replaces the record.
  ///
  /// A PUT, and the write matches: the form owns every list, so an entry the
  /// patient removed has to actually go. `updated_at` is stamped here rather
  /// than accepted from the client — the summary line quotes it, and a
  /// client-supplied modification time is not one to trust.
  async saveMedicalHistory(
    user: CurrentAppUser,
    dto: SaveMedicalHistoryDto,
  ): Promise<MedicalHistoryJson> {
    const patient = await this.required(user);

    // Encrypted at rest, entry by entry; see `data-cipher.ts`.
    patient.medical_history = {
      conditions: encryptList(cleanList(dto.conditions)),
      medications: encryptList(cleanList(dto.medications)),
      allergies: encryptList(cleanList(dto.allergies)),
      surgeries: encryptList(cleanList(dto.surgeries)),
      notes: encryptNullable(dto.notes?.trim() ? dto.notes.trim() : null),
      updated_at: new Date(),
    };

    await patient.save();

    this.logger.log(`medical history saved for user ${user.id}`);

    return toMedicalHistoryJson(patient) ?? emptyMedicalHistory();
  }

  // --- Notification settings ------------------------------------------------

  async settings(user: CurrentAppUser): Promise<PatientSettingsJson> {
    const patient = await this.required(user);
    return toSettingsJson(patient);
  }

  async updateSettings(
    user: CurrentAppUser,
    dto: UpdatePatientSettingsDto,
  ): Promise<PatientSettingsJson> {
    const patient = await this.required(user);

    patient.notification_preferences ??= defaultSettings();
    const preferences = patient.notification_preferences;

    // Field by field, and only what arrived. A screen that sends the one switch
    // that moved cannot then undo a change made on another device.
    if (dto.consultationReminders !== undefined) {
      preferences.consultationReminders = dto.consultationReminders;
    }
    if (dto.chatMessages !== undefined) {
      preferences.chatMessages = dto.chatMessages;
    }
    if (dto.promotions !== undefined) preferences.promotions = dto.promotions;
    if (dto.emailUpdates !== undefined) {
      preferences.emailUpdates = dto.emailUpdates;
    }

    // Mongoose does not notice a mutation inside a plain embedded object unless
    // it is told, and this one has no `_id` to track it by.
    patient.markModified('notification_preferences');
    await patient.save();

    return toSettingsJson(patient);
  }

  // --- Photo ----------------------------------------------------------------

  /// Stores an avatar and answers with the path the app renders it from.
  ///
  /// A path on this API rather than a link into the store, for the same reason
  /// `DoctorDocument` holds a key: a URL straight to the bytes either expires
  /// and breaks, or does not expire and is a permanent leak. The route is
  /// behind the bearer token, so the photo is exactly as private as the record.
  /// How many reports one patient may keep.
  ///
  /// Generous for a person and small enough that a profile read stays one
  /// document. Somebody uploading their fortieth scan is either a rare edge
  /// case or a script, and both are better met with a clear message than with a
  /// document that grows without limit.
  static readonly maxReports = 30;

  /// The reports on a patient record, always an array.
  ///
  /// A schema default only applies to documents written **after** it was
  /// added. Every patient who signed up before reports existed has no such
  /// field, and `[...patient.reports]` on one of them threw
  /// `patient.reports is not iterable` — a 500 on opening the medical record,
  /// for exactly the patients who have been here longest.
  ///
  /// Assigned rather than returned, so the callers that push and filter are
  /// working on a real array on the document and their `save()` writes it.
  private reportsOf(patient: PatientDoc): PatientReport[] {
    patient.reports ??= [];
    return patient.reports;
  }

  /// The reports on file, newest first.
  async reports(user: CurrentAppUser): Promise<PatientReportJson[]> {
    const patient = await this.required(user);

    return [...this.reportsOf(patient)]
      .sort((a, b) => b.uploadedAt.getTime() - a.uploadedAt.getTime())
      .map((report) => toReportJson(report));
  }

  /// Files a report — a photograph of a lab result, or a PDF of one.
  ///
  /// Appended, never replacing. Two blood tests six months apart are two
  /// results, and a patient who uploads the second has not withdrawn the first.
  async addReport(
    user: CurrentAppUser,
    title: string,
    file: UploadedDocument | undefined,
  ): Promise<PatientReportJson> {
    if (!file) {
      throw new BadRequestException({
        code: 'file_missing',
        message: 'Choose a file and try again.',
      });
    }

    const patient = await this.required(user);

    if (this.reportsOf(patient).length >= PatientsService.maxReports) {
      throw new BadRequestException({
        code: 'too_many_reports',
        message:
          `You can keep up to ${PatientsService.maxReports} reports. ` +
          'Remove one to add another.',
      });
    }

    const named = title.trim();

    const key = await this.storage.store({
      ownerId: user.id,
      fileName: file.originalname,
      mimeType: file.mimetype,
      bytes: file.buffer,
      folder: 'reports',
    });

    this.reportsOf(patient).push({
      // The file's own name when the patient did not type one. Better than
      // "Report 4": they chose the photo, and its name is the only thing left
      // that came from them.
      title: named.length > 0 ? named : file.originalname,
      storageKey: key,
      fileName: file.originalname,
      mimeType: file.mimetype,
      sizeBytes: file.size,
      uploadedAt: new Date(),
    } as PatientReport);

    await patient.save();

    this.logger.log(`report stored for user ${user.id}`);

    const stored = this.reportsOf(patient);
    return toReportJson(stored[stored.length - 1]);
  }

  /// Takes a report off the record, bytes and all.
  async removeReport(user: CurrentAppUser, reportId: string): Promise<void> {
    const patient = await this.required(user);

    const report = this.reportsOf(patient).find(
      (candidate) =>
        String((candidate as unknown as { _id: unknown })._id) === reportId,
    );

    if (!report) throw this.reportNotFound();

    const key = report.storageKey;

    patient.reports = this.reportsOf(
      patient,
    ).filter((candidate) => candidate !== report);
    await patient.save();

    // After the save. The other order would leave the record pointing at bytes
    // that are already gone if the save then failed.
    await this.storage.remove(key);
  }

  /// One report's bytes, for the viewer.
  async openReport(
    user: CurrentAppUser,
    reportId: string,
  ): Promise<StoredDocument> {
    const patient = await this.required(user);

    const report = this.reportsOf(patient).find(
      (candidate) =>
        String((candidate as unknown as { _id: unknown })._id) === reportId,
    );

    if (!report) throw this.reportNotFound();

    const stored = await this.storage.open(report.storageKey);

    // A record with no bytes behind it — rare, and worth its own answer: "we
    // cannot find the file" is a different problem from "that is not yours".
    if (!stored) throw this.reportNotFound();

    return stored;
  }

  private reportNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'report_missing',
      message: 'That report is no longer on file.',
    });
  }

  async savePhoto(
    user: CurrentAppUser,
    file: UploadedPhoto | undefined,
  ): Promise<{ photo_url: string }> {
    if (!file) {
      throw new BadRequestException({
        code: 'file_missing',
        message: 'Choose a photo and try again.',
      });
    }

    const patient = await this.required(user);

    const key = await this.storage.store({
      ownerId: user.id,
      fileName: file.originalname,
      mimeType: file.mimetype,
      bytes: file.buffer,
      folder: 'avatars',
      imagesOnly: true,
    });

    const previous = patient.photo_storage_key;

    patient.photo_storage_key = key;
    patient.photo_url = PatientsService.photoPath;
    await patient.save();

    // After the save, and only when the key actually changed. An avatar is
    // replaced rather than versioned — but deleting before the record points at
    // the new file would leave the patient with no photo if the save then
    // failed.
    if (previous && previous !== key) await this.storage.remove(previous);

    this.logger.log(`avatar stored for user ${user.id}`);

    return { photo_url: PatientsService.photoPath };
  }

  /// The stored bytes, or null when there is no photo. A stream rather than a
  /// buffer — see `DocumentStorageService.open`.
  async openPhoto(user: CurrentAppUser): Promise<StoredDocument | null> {
    const patient = await this.patients
      .findOne({ userId: user.objectId })
      .exec();

    const key = patient?.photo_storage_key;
    if (!key) return null;

    return this.storage.open(key);
  }

  async removePhoto(user: CurrentAppUser): Promise<{ photo_url: null }> {
    const patient = await this.required(user);

    const key = patient.photo_storage_key;

    patient.photo_storage_key = null;
    patient.photo_url = null;
    await patient.save();

    if (key) await this.storage.remove(key);

    return { photo_url: null };
  }

  // --- Dashboard and appointments -------------------------------------------

  /// The patient's home screen, in one read.
  async dashboard(user: CurrentAppUser): Promise<PatientDashboardJson> {
    const patient = await this.patients
      .findOne({ userId: user.objectId })
      .exec();

    const [live, completed, recent] = await Promise.all([
      // What they are in the middle of. At most one — `requestInstant` refuses
      // a second while one is open — but sorted anyway, so a record left behind
      // by an older build cannot make this arbitrary.
      this.consultations
        .findOne({
          patientUserId: user.objectId,
          status: { $in: ['searching', ...LIVE_STATUSES] },
        })
        .sort({ requestedAt: -1 })
        .exec(),
      // Every completed one, for the counts. A projection rather than whole
      // documents: this is three numbers, not a list to render.
      this.consultations
        .find(
          { patientUserId: user.objectId, status: 'completed' },
          { doctorId: 1, fee: 1 },
        )
        .exec(),
      this.consultations
        .find({ patientUserId: user.objectId })
        .sort({ requestedAt: -1 })
        // Eight rather than three: the home screen shows only the latest as
        // a card, and reads the rest for the doctors to offer under "Consult
        // again".
        .limit(8)
        .exec(),
    ]);

    const doctorsSeen = new Set(
      completed.filter((row) => row.doctorId).map((row) => String(row.doctorId)),
    );

    return {
      patientName: patient?.full_name ?? '',
      firstName: firstNameOf(patient?.full_name ?? ''),
      photoUrl: patient?.photo_storage_key ? PatientsService.photoPath : null,
      profileComplete: Boolean(patient?.full_name?.trim()),
      stats: {
        consultations: completed.length,
        doctorsSeen: doctorsSeen.size,
        spend: completed.reduce((total, row) => total + (row.fee ?? 0), 0),
        profileCompleteness: completenessOf(patient),
      },
      active: live ? await this.toAppointmentJson(live) : null,
      recent: await Promise.all(recent.map((row) => this.toAppointmentJson(row))),
      specialities: await this.specialitiesFor(user),
      medicalHistory: patient ? toMedicalHistoryJson(patient) : null,
    };
  }

  /// The patient's consultations, newest first.
  ///
  /// `upcoming` is everything still in flight and `past` everything that has
  /// stopped — including the ones that never connected. A cancelled request is
  /// part of the history a patient is entitled to see; hiding it would leave
  /// them unable to tell a call they abandoned from one that failed.
  async appointments(
    user: CurrentAppUser,
    filter: AppointmentFilter = 'all',
    limit = 20,
  ): Promise<PatientAppointmentJson[]> {
    const status = statusFilterFor(filter);

    // Upcoming reads forwards, soonest first; past reads backwards, newest
    // first. One sort for both put next month's booking above this morning's
    // call on a list headed Upcoming.
    const rows = await this.consultations
      .find({
        patientUserId: user.objectId,
        ...(status ? { status } : {}),
      })
      .sort(
        filter === 'upcoming'
          ? { scheduledAt: 1, requestedAt: 1 }
          : { requestedAt: -1 },
      )
      .limit(Math.min(Math.max(limit, 1), 100))
      .exec();

    return Promise.all(rows.map((row) => this.toAppointmentJson(row)));
  }

  /// What this patient has consulted, commonest first.
  ///
  /// Read off the **doctors** they saw rather than off the consultation's own
  /// `speciality` column, which only holds a filter the patient happened to
  /// apply on the way in and is null for every Consult Now. Who they actually
  /// spoke to is the honest record of what they consult about.
  ///
  /// Cancelled and expired requests are excluded: nobody was consulted, so
  /// nothing was consulted about.
  private async specialitiesFor(
    user: CurrentAppUser,
  ): Promise<PatientSpecialityJson[]> {
    const rows = await this.consultations.aggregate<{
      _id: string | null;
      count: number;
    }>([
      {
        $match: {
          patientUserId: user.objectId,
          doctorId: { $ne: null },
          status: { $nin: ['cancelled', 'expired'] },
        },
      },
      { $group: { _id: '$doctorId', count: { $sum: 1 } } },
      {
        $lookup: {
          from: 'doctors',
          localField: '_id',
          foreignField: '_id',
          as: 'doctor',
        },
      },
      { $unwind: '$doctor' },
      { $group: { _id: '$doctor.specialty', count: { $sum: '$count' } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: 4 },
    ]);

    return rows
      .filter((row): row is { _id: string; count: number } =>
        Boolean(row._id?.trim()),
      )
      .map((row) => ({ id: row._id, name: row._id, count: row.count }));
  }

  // --- Plumbing -------------------------------------------------------------

  /// The caller's record, or a 404 they can act on.
  ///
  /// Every write above is an *edit*. Creating the record here would let a form
  /// that never asked for consent bring a patient into existence without it —
  /// the rule `update` has always followed.
  private async required(user: CurrentAppUser): Promise<PatientDoc> {
    const patient = await this.patients
      .findOne({ userId: user.objectId })
      .exec();

    if (!patient) {
      throw new NotFoundException({
        code: 'profile_missing',
        message: 'Your profile is not set up yet.',
      });
    }

    return patient;
  }

  private async toAppointmentJson(
    consultation: ConsultationDoc,
  ): Promise<PatientAppointmentJson> {
    const doctor = consultation.doctorId
      ? await this.doctors.findById(consultation.doctorId).exec()
      : null;

    const doctorJson = doctor ? toDoctorJson(doctor) : null;

    // The consultation points at its payment once it was paid; a failed or
    // abandoned checkout only points back the other way.
    const payment = consultation.paymentId
      ? await this.payments.findById(consultation.paymentId).lean().exec()
      : await this.payments
          .findOne({ consultationId: consultation._id })
          .sort({ createdAt: -1 })
          .lean()
          .exec();

    const isLive =
      consultation.status === 'searching' ||
      (LIVE_STATUSES as readonly string[]).includes(consultation.status);

    return {
      id: consultation.id as string,
      status: consultation.status,
      mode: consultation.mode,
      // Reads better than an empty name on a request that has not reached
      // anybody yet, and the row is rendered before a doctor exists.
      doctorName: doctorJson?.name ?? 'Finding a doctor',
      doctorSpeciality: doctorJson?.speciality ?? '',
      doctorId: doctorJson?.id ?? null,
      fee: consultation.fee,
      kind: consultation.scheduledAt ? 'scheduled' : 'instant',
      scheduledAt: consultation.scheduledAt?.toISOString() ?? null,
      concern: consultation.concern ?? null,
      requestedAt: consultation.requestedAt.toISOString(),
      startedAt: consultation.startedAt?.toISOString() ?? null,
      endedAt: consultation.endedAt?.toISOString() ?? null,
      durationSeconds: durationOf(consultation),
      rating: consultation.rating,
      isAnonymous: consultation.isAnonymous,
      // Only while it could still be joined. A finished consultation carrying a
      // room is a room somebody could walk back into.
      channelId: isLive ? consultation.channelId : null,
      paymentStatus: paymentStatusOf(payment),
      paymentId: payment?.razorpayPaymentId ?? null,
      paidAt: (
        consultation.paidAt ?? payment?.verifiedAt ?? payment?.capturedAt
      )?.toISOString() ?? null,
      paymentMethod: payment?.method ?? null,
      refundedAmount: Math.round((payment?.refundedPaise ?? 0) / 100),
      amountPaid: payment ? Math.round(payment.amountPaise / 100) : null,
      platformFee: payment?.platformFee ?? null,
      doctorRegistrationNumber: doctor?.registrationNumber ?? null,
    };
  }

  private toJson(
    patient: PatientDoc,
    user: CurrentAppUser,
  ): PatientAccountJson {
    return {
      id: patient.id as string,
      full_name: patient.full_name,
      email: patient.email,
      // From the session, never from the patients collection — the verified
      // number is the one on `users`, and there is only ever one copy of it.
      phone: user.phone,
      date_of_birth: patient.date_of_birth
        ? patient.date_of_birth.toISOString().slice(0, 10)
        : null,
      gender: patient.gender,
      blood_group: patient.blood_group,
      // Derived from the key rather than read from the column, so a record
      // written before this route existed still serves its photo.
      photo_url: patient.photo_storage_key ? PatientsService.photoPath : null,
      medical_history: toMedicalHistoryJson(patient),
    };
  }
}

/// Trimmed, blanks dropped, duplicates removed, order kept.
///
/// The form lets a patient type freely, and "Asthma", "asthma " and "Asthma"
/// again are one condition. Compared case-insensitively but stored as typed —
/// the patient's own capitalisation is the one the doctor should read.
function cleanList(values: string[]): string[] {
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

/// Null when nothing has ever been recorded, so the profile screen can offer to
/// start a record rather than render four empty lists as though they were the
/// answer.
function toReportJson(report: PatientReport): PatientReportJson {
  return {
    id: String((report as unknown as { _id: unknown })._id),
    title: report.title,
    fileName: report.fileName,
    mimeType: report.mimeType,
    sizeBytes: report.sizeBytes,
    uploadedAt: report.uploadedAt.toISOString(),
  };
}

function toMedicalHistoryJson(patient: PatientDoc): MedicalHistoryJson | null {
  const history = patient.medical_history;
  if (!history) return null;

  const isEmpty =
    (history.conditions?.length ?? 0) === 0 &&
    (history.medications?.length ?? 0) === 0 &&
    (history.allergies?.length ?? 0) === 0 &&
    (history.surgeries?.length ?? 0) === 0 &&
    !history.notes;

  if (isEmpty) return null;

  return {
    conditions: decryptList(history.conditions),
    medications: decryptList(history.medications),
    allergies: decryptList(history.allergies),
    surgeries: decryptList(history.surgeries),
    notes: decryptNullable(history.notes),
    updated_at: history.updated_at?.toISOString() ?? null,
  };
}

function emptyMedicalHistory(): MedicalHistoryJson {
  return {
    conditions: [],
    medications: [],
    allergies: [],
    surgeries: [],
    notes: null,
    updated_at: null,
  };
}

function defaultSettings(): PatientSettingsJson {
  return {
    consultationReminders: true,
    chatMessages: true,
    promotions: false,
    emailUpdates: false,
  };
}

function toSettingsJson(patient: PatientDoc): PatientSettingsJson {
  const preferences = patient.notification_preferences;

  return {
    consultationReminders: preferences?.consultationReminders ?? true,
    chatMessages: preferences?.chatMessages ?? true,
    promotions: preferences?.promotions ?? false,
    emailUpdates: preferences?.emailUpdates ?? false,
  };
}

/// How complete the record is, as a percentage over the six things a patient
/// can fill in themselves.
///
/// Computed here rather than in the app, because the app must not have to know
/// which fields exist in order to know how many are missing — adding one would
/// otherwise silently make every patient complete again.
function completenessOf(patient: PatientDoc | null): number {
  if (!patient) return 0;

  const filled = [
    Boolean(patient.full_name?.trim()),
    Boolean(patient.email),
    Boolean(patient.date_of_birth),
    Boolean(patient.gender),
    Boolean(patient.blood_group),
    toMedicalHistoryJson(patient) !== null,
  ].filter(Boolean).length;

  return Math.round((filled / 6) * 100);
}

function firstNameOf(fullName: string): string | null {
  const first = fullName.trim().split(/\s+/)[0];
  return first ? first : null;
}

/// Which statuses a filter selects, or undefined for everything.
function statusFilterFor(
  filter: AppointmentFilter,
): { $in: string[] } | undefined {
  switch (filter) {
    // Bookings included. A patient with an appointment on Thursday opens this
    // list to look at exactly that, and it was the one thing the filter left
    // out.
    case 'upcoming':
      return { $in: [...UPCOMING_STATUSES] };
    case 'past':
      return { $in: [...FINISHED_STATUSES] };
    case 'all':
      return undefined;
  }
}

/// How long the call ran. The same expression `ConsultationsService` uses, and
/// for the same reason: both timestamps are the server's, so the number does
/// not depend on either phone's clock.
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

/// What the receipt says about the money, in the four words a patient reads.
///
/// `paid` and `captured` are one state to a patient — the difference is which
/// side confirmed it. A partial refund still reads `refunded`, with the amount
/// beside it.
function paymentStatusOf(
  payment: Pick<Payment, 'status' | 'refundedPaise'> | null,
): PatientAppointmentJson['paymentStatus'] {
  if (!payment) return null;
  if (payment.status === 'refunded' || payment.refundedPaise > 0) {
    return 'refunded';
  }
  if (payment.status === 'paid' || payment.status === 'captured') return 'paid';
  if (payment.status === 'failed') return 'failed';
  return 'pending';
}
