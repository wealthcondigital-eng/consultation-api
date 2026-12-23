import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';

import { encryptNullable, encryptText } from '@/common/crypto/data-cipher';
import type { CurrentAppUser } from '@/common/auth/app-jwt.guard';
import {
  ConsultationsService,
  startOfToday,
  toDoctorJson,
  type ConsultationDoctorJson,
} from '@/consultations/consultations.service';
import {
  Consultation,
  LIVE_STATUSES,
  UPCOMING_STATUSES,
  type ConsultationDoc,
  type ConsultationStatus,
} from '@/database/schemas/consultation.schema';
import {
  DoctorBankAccount,
  type DoctorBankAccountDoc,
} from '@/database/schemas/doctor-bank-account.schema';
import {
  Doctor,
  WEEKDAYS,
  type AvailabilityWindow,
  type DoctorDoc,
  type Weekday,
} from '@/database/schemas/doctor.schema';
import { Patient, type PatientDoc } from '@/database/schemas/patient.schema';
import {
  DocumentStorageService,
  type StoredDocument,
} from '@/documents/document-storage.service';
import { PushService } from '@/push/push.service';
import {
  VerificationEvent,
  type VerificationEventDoc,
} from '@/database/schemas/verification-event.schema';

import type {
  AvailabilityWindowDto,
  SaveAvailabilityDto,
} from './dto/save-availability.dto';
import { uniqueTrimmed } from './doctor-practice.service';
import type { SetPresenceDto } from './dto/set-presence.dto';
import type { SubmitApplicationDto } from './dto/submit-application.dto';
import type { UpdateFeeDto } from './dto/update-fee.dto';
import { hasFeeFilter } from '../common/consultation-fee';

/// One bookable start time, as `ApiScheduleRemoteDataSource._slotFrom` reads it.
export interface DoctorScheduleSlotJson {
  /// `HH:mm` on the doctor's own clock. Not an instant: the slot is a time on
  /// the wall where they are sitting, and converting it to UTC and back is how
  /// a 3 PM appointment becomes noon.
  time: string;

  /// False when somebody already has it. Kept on the grid rather than dropped —
  /// see `DoctorsService.scheduleById`.
  available: boolean;
}

/// One day the doctor works, with the slots left on it.
export interface DoctorScheduleDayJson {
  /// `YYYY-MM-DD`.
  date: string;
  isToday: boolean;
  slots: DoctorScheduleSlotJson[];
}

/// What `GET /doctors/:id/schedule` answers.
export interface DoctorScheduleJson {
  consultationMinutes: number;

  /// Only the days this doctor actually works, earliest first. A day they do
  /// not work is absent rather than empty — an empty day on the strip is a tap
  /// that leads nowhere.
  days: DoctorScheduleDayJson[];
}

/// The wire shape `ApiDoctorOnboardingRemoteDataSource._applicationFrom` reads.
///
/// Four fields, and that is deliberate: this is what a doctor is shown about
/// their own application. Reviewer names, per-document decisions and internal
/// notes belong to the console, and are not sent here.
export interface ApplicationJson {
  id: string;
  status: string;
  submittedAt: string | null;
  rejectionReason: string | null;
}

/// What `fetchPracticeSetup` reads. The fee options and the progress figure are
/// the screen's, not the server's — they are presentation, and the app already
/// holds them.
export interface PracticeSetupJson {
  videoFee: number | null;
  audioFee: number | null;
}

/// The shape `_daysFrom` and `_slotsFrom` parse, under an `availability` key.
export interface AvailabilityJson {
  isOnline: boolean;
  days: Weekday[];
  slots: { startMinute: number; endMinute: number }[];
}

/// The doctor's own profile, as their profile screen renders it. Wider than
/// `ConsultationDoctorJson`, which is what a *patient* is shown — a doctor sees
/// their registration number and their review status; nobody else does.
export interface DoctorProfileJson {
  id: string;
  fullName: string;
  displayName: string;
  phone: string | null;
  email: string | null;
  medicalDegree: string | null;
  registrationNumber: string | null;
  specialty: string | null;
  state: string | null;
  city: string | null;
  yearsOfExperience: number | null;
  bio: string | null;
  languages: string[];
  /// A path on this API, or null. Never a link into the store — see
  /// `DoctorPracticeService.savePhoto`.
  photoUrl: string | null;
  status: string;
  rejectionReason: string | null;
  submittedAt: string | null;
  fees: { video: number | null; audio: number | null };
  availability: AvailabilityJson;
  rating: { average: number; count: number };
  hasCertificate: boolean;
}

/// What `DoctorDashboard` and `DoctorAppointment` in the app parse.
export interface DoctorDashboardJson {
  doctorName: string;
  speciality: string;
  isOnline: boolean;
  status: string;
  /// A path on this API, or null when the doctor has not added a photo.
  photoUrl: string | null;
  stats: {
    consults: number;
    patients: number;
    rating: number;
    /// What today's completed consultations were charged at, in whole rupees.
    /// The same figure `GET /doctors/me/earnings?period=today` reports, from
    /// the same rows — put here so the home screen does not need a second call
    /// to show a doctor what their day is worth.
    earningsToday: number;
    /// Every consultation this doctor has completed, ever. What the home
    /// screen sets beside the count still ahead.
    completedTotal: number;
  };
  appointments: {
    id: string;
    patientName: string;
    /// Where the doctor can fetch the patient's photo, or null when there is
    /// none — and always null on an anonymous consultation.
    patientPhotoUrl: string | null;
    mode: string;
    startsAt: string;
    status: string;
    isAnonymous: boolean;
    channelId: string;
    /// `instant` or `scheduled`, so the card can say which it is rather than
    /// making the doctor work it out from the time.
    kind: string;
    /// Set on a booking, null on a live call.
    scheduledAt: string | null;
    /// What the patient wrote when they booked. The reason the doctor opens
    /// the card at all.
    concern: string | null;
  }[];
}

/// One review a patient left, as the doctor's public profile shows it.
export interface DoctorReviewJson {
  id: string;
  rating: number;
  comment: string;
  /// Always `Verified patient`. See `DoctorsService.reviewsFor` for why the
  /// person is not named.
  authorName: string;
  mode: string;
  createdAt: string;
}

/// One doctor as a patient reads them before deciding, which is the listing row
/// plus everything that is too expensive or too long to put on every row.
export interface PublicDoctorProfileJson extends ConsultationDoctorJson {
  consultationsDone: number;
  city: string | null;
  reviews: DoctorReviewJson[];
}

/// How much of the diary the dashboard is asking for.
///
/// `today` is the calls in front of the doctor right now, which is what this
/// endpoint used to be able to answer at all. `upcoming` is the whole schedule
/// ahead, bookings included, and is the default because it is what the app has
/// been asking for.
export type DashboardScope = 'today' | 'upcoming';

export interface DirectoryQuery {
  speciality?: string;
  search?: string;
  availableNow?: boolean;
  limit?: number;
}

/// One uploaded file, as multer hands it over.
///
/// Declared rather than imported: `Express.Multer.File` needs `@types/multer`,
/// and a four-field structural type is a smaller thing to own than a types
/// package whose only use is this shape.
export interface UploadedDocument {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

/// A Mongo duplicate-key error, as thrown by a unique index.
function isDuplicateKey(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 11000
  );
}

@Injectable()
export class DoctorsService {
  private readonly logger = new Logger(DoctorsService.name);

  /// How many reviews ride along on a profile read. Enough to judge a doctor
  /// by; the rest are one tap away on `/doctors/:id/reviews`.
  static readonly profileReviewLimit = 10;

  constructor(
    @InjectModel(Doctor.name) private readonly doctors: Model<DoctorDoc>,
    @InjectModel(DoctorBankAccount.name)
    private readonly bankAccounts: Model<DoctorBankAccountDoc>,
    @InjectModel(VerificationEvent.name)
    private readonly events: Model<VerificationEventDoc>,
    @InjectModel(Consultation.name)
    private readonly consultations: Model<ConsultationDoc>,
    // Only for the dashboard's patient cards: the name and photo a patient has
    // on their profile *now*, rather than what was copied onto the booking.
    @InjectModel(Patient.name)
    private readonly patientRecords: Model<PatientDoc>,
    private readonly storage: DocumentStorageService,
    /// Only to ask which Online doctors have a device to ring — see
    /// `ConsultationsService.reachableDoctorIds`.
    private readonly push: PushService,
  ) {}

  /// Stores a doctor's certificate and answers with the key it went under.
  ///
  /// Separate from `submit` because the app uploads while the doctor is still on
  /// the form: a file that cannot be stored should stop them at the field that
  /// caused it, not after they have filed an application with a document
  /// reference pointing at nothing.
  async storeCertificate(
    user: CurrentAppUser,
    file: UploadedDocument | undefined,
  ): Promise<string> {
    if (!file) {
      throw new BadRequestException({
        code: 'file_missing',
        message: 'Attach your degree certificate and try again.',
      });
    }

    const key = await this.storage.store({
      ownerId: user.id,
      fileName: file.originalname,
      mimeType: file.mimetype,
      bytes: file.buffer,
    });

    this.logger.log(`certificate stored for user ${user.id}`);

    return key;
  }

  /// Files a registration for review.
  ///
  /// Upsert rather than insert, because the form is reachable again after a
  /// rejection: the doctor corrects what the reviewer objected to and files the
  /// same record again, which keeps one row per doctor and one audit trail.
  async submit(
    user: CurrentAppUser,
    dto: SubmitApplicationDto,
  ): Promise<ApplicationJson> {
    const existing = await this.doctors
      .findOne({ userId: user.objectId })
      .exec();

    if (existing?.verification.status === 'approved') {
      // Re-filing over an approval would silently drop a doctor back into the
      // queue and undo a decision someone is accountable for.
      throw new ConflictException({
        code: 'already_approved',
        message: 'Your registration has already been approved.',
      });
    }

    const doctor = existing ?? new this.doctors({ userId: user.objectId });

    doctor.fullName = dto.fullName.trim();
    doctor.phone = user.phone;
    doctor.medicalDegree = dto.medicalDegree;
    doctor.registrationNumber = dto.registrationNumber.trim();
    // Trimmed, because the patient-side filter matches it exactly and a typed
    // specialty with a trailing space would match nothing.
    doctor.specialty = dto.specialty.trim();
    if (dto.languages) doctor.languages = uniqueTrimmed(dto.languages);
    doctor.state = dto.state;
    doctor.city = dto.city;
    doctor.yearsOfExperience = dto.yearsOfExperience;
    doctor.verifiedFields = dto.verifiedFields ?? [];

    if (dto.certificate) {
      // The key came back from `storeCertificate`, so it must name this
      // doctor's own folder. Checked rather than trusted: the app sends the
      // value back over the wire, and a doctor who edited it could otherwise
      // attach a file belonging to someone else.
      if (!DocumentStorageService.ownedBy(dto.certificate.path, user.id)) {
        throw new ForbiddenException({
          code: 'certificate_not_yours',
          message: 'That file could not be attached. Upload it again.',
        });
      }

      const stored = await this.storage.stat(dto.certificate.path);

      if (!stored) {
        // Upload and submit are two requests, and the first can have failed
        // while the app carried on. Better to send the doctor back to the field
        // than to file an application whose certificate does not exist.
        throw new BadRequestException({
          code: 'certificate_missing',
          message: 'Your certificate was not uploaded. Attach it again.',
        });
      }

      // Replaces any previous degree certificate rather than appending: a
      // resubmission supersedes what the reviewer objected to, and keeping both
      // would leave them guessing which one counts.
      doctor.documents = [
        ...doctor.documents.filter((document) => document.type !== 'degree'),
        {
          type: 'degree',
          // The degree's name is its type. `title` is for the certificates a
          // doctor adds afterwards, which are theirs to name.
          title: null,
          storageKey: dto.certificate.path,
          fileName: dto.certificate.name,
          // Read off the stored file rather than off the request. A reviewer
          // deciding whether a scan is legible should be told the size of the
          // bytes on disk, not the size the uploader said they were.
          sizeBytes: stored.sizeBytes,
          mimeType: stored.mimeType,
          source: dto.certificate.source,
          // The moment the bytes landed, not the moment the form was filed. The
          // two are seconds apart in practice and the stored one is the true
          // answer to "when was this file received".
          uploadedAt: stored.uploadedAt,
          review: {
            decision: 'pending',
            note: null,
            reviewedBy: null,
            reviewedByName: null,
            reviewedAt: null,
          },
        },
      ];
    }

    doctor.verification.status = 'under_review';
    doctor.verification.submittedAt = new Date();
    // Cleared on resubmission: the old reason described a version of the
    // application that no longer exists, and the schema refuses to hold a
    // reason against a status that is not a rejection.
    doctor.verification.rejectionReason = null;
    doctor.verification.reviewedAt = null;
    doctor.verification.reviewedBy = null;
    doctor.verification.reviewedByName = null;

    try {
      await doctor.save();
    } catch (error) {
      if (isDuplicateKey(error)) {
        // The sparse unique index on registrationNumber. Worth its own message:
        // a council number belongs to one doctor, so a collision is either a
        // typo or something a reviewer needs to see.
        throw new ConflictException({
          code: 'registration_number_taken',
          message:
            'That registration number is already on file. Check it, or contact support if it is yours.',
        });
      }
      throw error;
    }

    await this.saveBankAccount(doctor, dto);

    // Append-only, and written after the save so an event never describes a
    // submission that failed. `actorName` is null because the doctor did this,
    // not an administrator.
    await this.events.create({
      doctorId: doctor._id,
      doctorName: doctor.fullName,
      action: 'submitted',
      actorId: null,
      actorName: null,
    });

    this.logger.log(`application submitted by user ${user.id}`);

    return toApplicationJson(doctor);
  }

  /// The caller's own application, or null when they have never filed one.
  async myApplication(user: CurrentAppUser): Promise<ApplicationJson | null> {
    const doctor = await this.doctors.findOne({ userId: user.objectId }).exec();
    return doctor ? toApplicationJson(doctor) : null;
  }

  /// Read by id, for the screen that polls while the doctor waits.
  ///
  /// Scoped to the caller even though the id is their own: an endpoint that
  /// takes an id and does not check ownership is one guessed id away from
  /// leaking another doctor's review status.
  async applicationById(
    user: CurrentAppUser,
    id: string,
  ): Promise<ApplicationJson> {
    if (!Types.ObjectId.isValid(id)) throw this.notFound();

    const doctor = await this.doctors.findById(id).exec();

    if (!doctor || !doctor.userId.equals(user.objectId)) {
      // The same answer for "does not exist" and "is not yours", so the route
      // cannot be used to discover which ids are real.
      throw this.notFound();
    }

    return toApplicationJson(doctor);
  }

  // --- Practice setup -------------------------------------------------------

  /// What the practice-setup screen opens on.
  ///
  /// Never 404: a doctor who has not chosen a fee yet is an expected state, and
  /// the screen falls back to the platform's suggestion when `videoFee` is
  /// null. Answering "not found" here would put an error on a screen whose job
  /// is to ask a question for the first time.
  async practiceSetup(user: CurrentAppUser): Promise<PracticeSetupJson> {
    const doctor = await this.doctors.findOne({ userId: user.objectId }).exec();

    return {
      videoFee: doctor?.fees?.video ?? null,
      audioFee: doctor?.fees?.audio ?? null,
    };
  }

  /// Sets one or both consultation fees.
  ///
  /// Field by field, and only what arrived — an absent field means "leave it
  /// alone", which is what lets the fee screen save the audio price without
  /// restating the video one. Both being absent is refused rather than treated
  /// as a successful no-op: a screen that sent nothing did not mean to, and
  /// answering 200 would let it show "saved" over an unchanged record.
  async saveFee(
    user: CurrentAppUser,
    dto: UpdateFeeDto,
  ): Promise<PracticeSetupJson> {
    if (dto.videoFee === undefined && dto.audioFee === undefined) {
      throw new BadRequestException({
        code: 'fee_missing',
        message: 'Set a video or an audio consultation fee.',
      });
    }

    const doctor = await this.profileFor(user);

    if (dto.videoFee !== undefined) doctor.fees.video = dto.videoFee;
    if (dto.audioFee !== undefined) doctor.fees.audio = dto.audioFee;

    // Mongoose does not notice a mutation inside a plain embedded object unless
    // it is told, and `ConsultationFees` has no `_id` to track it by. Without
    // this a fee written on a record whose `fees` path was filled in by
    // `withScheduleDefaults` rather than by Mongoose can be dropped silently —
    // the request answers 200 and the value is not there on the next read.
    doctor.markModified('fees');
    await doctor.save();

    this.logger.log(
      `fees set by user ${user.id} ` +
        `(video ${doctor.fees.video ?? '—'}, audio ${doctor.fees.audio ?? '—'})`,
    );

    return { videoFee: doctor.fees.video, audioFee: doctor.fees.audio };
  }

  // --- Availability ---------------------------------------------------------

  /// The stored schedule, or the empty one for a doctor who has not set hours.
  async availability(user: CurrentAppUser): Promise<AvailabilityJson> {
    const doctor = await this.doctors.findOne({ userId: user.objectId }).exec();

    return toAvailabilityJson(doctor);
  }

  /// Replaces the whole schedule.
  ///
  /// PUT rather than PATCH, and the write matches: the screen owns every day
  /// and every window, so a slot the doctor removed has to actually disappear
  /// rather than being merged back in.
  async saveAvailability(
    user: CurrentAppUser,
    dto: SaveAvailabilityDto,
  ): Promise<AvailabilityJson> {
    const slots = normaliseSlots(dto.slots);

    // Both checked here rather than in the DTO because each needs the whole set
    // in hand, not one field. The messages are the doctor's to read, and they
    // name what to do rather than what was wrong.
    for (const slot of slots) {
      if (slot.endMinute <= slot.startMinute) {
        throw new BadRequestException({
          code: 'slot_backwards',
          message: 'A time slot has to end after it starts.',
        });
      }
    }

    for (let index = 1; index < slots.length; index += 1) {
      if (slots[index].startMinute < slots[index - 1].endMinute) {
        throw new BadRequestException({
          code: 'slots_overlap',
          message: 'Two of those time slots overlap. Remove one and try again.',
        });
      }
    }

    // Only when the doctor says they are online: being available with no hours
    // is a state a patient sees as bookable and finds nothing to book.
    if (
      dto.isOnline === true &&
      (dto.days.length === 0 || slots.length === 0)
    ) {
      throw new BadRequestException({
        code: 'availability_incomplete',
        message: 'Pick at least one day and one time slot.',
      });
    }

    const doctor = await this.profileFor(user);

    // The same rule `setPresence` enforces, because this is the same flag.
    // Two routes wrote `availability.isOnline` and only one of them checked
    // that the doctor was approved, so the availability screen could set a
    // doctor online mid-review — a dial reading Online while matching skips
    // them, which reads as the platform having gone quiet rather than as a
    // registration that has not been decided.
    if (dto.isOnline === true && doctor.verification.status !== 'approved') {
      throw new ForbiddenException({
        code: 'not_approved',
        message:
          'Your hours are saved. You can take consultations once your ' +
          'registration is approved.',
      });
    }

    doctor.availability.days = [...new Set(dto.days)];
    doctor.availability.slots = slots;
    if (dto.isOnline !== undefined) doctor.availability.isOnline = dto.isOnline;
    doctor.availability.updatedAt = new Date();

    // Going online is a promise to answer *now*, so it is also evidence of the
    // app being there — the same write `setPresence` makes. Without it a doctor
    // who went online from this screen was online with a null `lastSeenAt`,
    // which the matcher reads as stale and skips: saved, and still not
    // reachable.
    if (dto.isOnline === true) doctor.availability.lastSeenAt = new Date();

    // See `saveFee`: an embedded object with no `_id` needs telling.
    doctor.markModified('availability');
    await doctor.save();

    this.logger.log(
      `availability saved by user ${user.id} ` +
        `(${doctor.availability.days.length} days, ${slots.length} slots)`,
    );

    return toAvailabilityJson(doctor);
  }

  // --- Profile, dashboard and presence ---------------------------------------

  /// Everything the doctor's own profile screen shows about them.
  ///
  /// Their record as they filled it in, plus what the review made of it. Never
  /// 404: a doctor part-way through registration has a profile worth showing,
  /// and the screen renders the gaps as gaps.
  async profile(user: CurrentAppUser): Promise<DoctorProfileJson> {
    const doctor = await this.profileFor(user);

    return {
      id: doctor.id as string,
      fullName: doctor.fullName,
      displayName: withTitle(doctor.fullName),
      phone: doctor.phone ?? user.phone,
      email: doctor.email,
      medicalDegree: doctor.medicalDegree,
      registrationNumber: doctor.registrationNumber,
      specialty: doctor.specialty,
      state: doctor.state,
      city: doctor.city,
      yearsOfExperience: doctor.yearsOfExperience,
      bio: doctor.bio ?? null,
      languages: doctor.languages ?? [],
      photoUrl: doctor.photoStorageKey ? DOCTOR_PHOTO_PATH : null,
      status: doctor.verification.status,
      rejectionReason: doctor.verification.rejectionReason,
      submittedAt: doctor.verification.submittedAt?.toISOString() ?? null,
      fees: {
        video: doctor.fees?.video ?? null,
        audio: doctor.fees?.audio ?? null,
      },
      availability: {
        isOnline: doctor.availability?.isOnline ?? false,
        days: doctor.availability?.days ?? [],
        slots: (doctor.availability?.slots ?? []).map((slot) => ({
          startMinute: slot.startMinute,
          endMinute: slot.endMinute,
        })),
      },
      rating: {
        average: doctor.rating?.average ?? 0,
        count: doctor.rating?.count ?? 0,
      },
      // The certificate itself is not linked here. A doctor re-reading their own
      // paperwork is not a flow the app has, and a URL that exists is a URL that
      // leaks — the console mints one per view for a reviewer who needs it.
      hasCertificate: doctor.documents.some(
        (document) => document.type === 'degree',
      ),
    };
  }

  /// The doctor's home screen, in one read.
  ///
  /// The numbers are real rows, not a stored counter: `consults` and `patients`
  /// are today's completed consultations and the distinct people in them, and
  /// `rating` is the running average patients have left. A counter would drift
  /// the first time a consultation was corrected; three aggregations over an
  /// indexed day of rows will not.
  /// [scope] widens the appointment list from what is happening *now* to the
  /// whole diary ahead. The app has been sending `?scope=upcoming` since the
  /// dashboard started grouping by date and this end ignored it, which is a
  /// large part of why a booked appointment never appeared: even once the row
  /// existed, the only query run here selected live calls.
  async dashboard(
    user: CurrentAppUser,
    scope: DashboardScope = 'upcoming',
  ): Promise<DoctorDashboardJson> {
    const doctor = await this.profileFor(user);
    const since = startOfToday();

    // `today` keeps the old behaviour — the calls in front of the doctor right
    // now. `upcoming` adds the bookings, which is what a diary is.
    const statuses =
      scope === 'today' ? [...LIVE_STATUSES] : [...UPCOMING_STATUSES];

    const [completedToday, live, completedTotal] = await Promise.all([
      this.consultations
        .find({
          doctorId: doctor._id,
          status: 'completed',
          endedAt: { $gte: since },
        })
        .exec(),
      // What the doctor still has in front of them. Sorted by when it is *for*
      // rather than by when it arrived: a booking made last week for this
      // afternoon belongs above a request filed an hour ago for next month.
      // Mongo sorts a null `scheduledAt` first, which is right — a call
      // happening now outranks every appointment.
      this.consultations
        .find({
          doctorId: doctor._id,
          status: { $in: statuses },
          // A booking whose slot has been and gone is no longer upcoming, and
          // the status does not say so: nothing moves a `scheduled` row on
          // when neither side turns up, so a 9:00 AM nobody took was still
          // being sent at half past eleven — at the top of a list headed
          // Upcoming, which is the first thing the doctor reads.
          //
          // The grace window is one consultation's length, so a doctor who
          // opens the app a few minutes late still has a way into a call the
          // patient is sitting in. `$or` rather than a plain range because an
          // instant consultation has no `scheduledAt` at all and must not be
          // filtered out by a comparison against a missing field.
          $or: [
            { scheduledAt: null },
            {
              scheduledAt: {
                $gte: new Date(
                  Date.now() - DoctorsService.consultationMinutes * 60_000,
                ),
              },
            },
          ],
        })
        .sort({ scheduledAt: 1, requestedAt: 1 })
        .exec(),
      this.consultations
        .countDocuments({ doctorId: doctor._id, status: 'completed' })
        .exec(),
    ]);

    // The patient as they are now. `patientName` on the row is a copy taken
    // when they booked — often their phone number, because they had not filled
    // in a name yet — and a patient who has since set one should not stay a
    // number on the doctor's diary. One query for the whole list.
    //
    // Anonymous rows are left out entirely: looking up the account behind an
    // alias is the one thing anonymity here promises not to do.
    const named = live.filter((row) => !row.isAnonymous);
    const patients = new Map<string, { name: string; hasPhoto: boolean }>(
      named.length === 0
        ? []
        : (
            await this.patientRecords
              .find({ userId: { $in: named.map((row) => row.patientUserId) } })
              .select('userId full_name photo_storage_key')
              .lean()
              .exec()
          ).map((patient) => [
            String(patient.userId),
            {
              name: patient.full_name?.trim() ?? '',
              hasPhoto: Boolean(patient.photo_storage_key),
            },
          ]),
    );

    const patientsSeen = new Set(
      completedToday.map((row) => String(row.patientUserId)),
    );

    return {
      doctorName: withTitle(doctor.fullName),
      speciality: doctor.specialty ?? 'General Physician',
      isOnline: doctor.availability?.isOnline ?? false,
      status: doctor.verification.status,
      photoUrl: doctor.photoStorageKey ? DOCTOR_PHOTO_PATH : null,
      stats: {
        consults: completedToday.length,
        patients: patientsSeen.size,
        rating: doctor.rating?.average ?? 0,
        earningsToday: completedToday.reduce(
          (total, row) => total + (row.fee ?? 0),
          0,
        ),
        completedTotal,
      },
      appointments: live.map((row) => {
        const patientId = String(row.patientUserId);
        const current = row.isAnonymous ? undefined : patients.get(patientId);

        return {
          id: row.id as string,
          patientName: current?.name || row.patientName,
          // Guarded by `DoctorPracticeService.openPatientPhoto`, which lets a
          // doctor read the photo of any named patient they have a consultation
          // with — a booking counts.
          patientPhotoUrl: current?.hasPhoto
            ? `/doctors/me/patients/${patientId}/photo`
            : null,
          // Null on an anonymous consultation, and that is the whole point: the
          // id is what the card taps through to the patient's history, and
          // joining an alias to the account behind it is the one thing
          // anonymity here promises not to do.
          patientId: row.isAnonymous ? null : String(row.patientUserId),
          mode: row.mode,
          // What the card puts a clock time against. The booked time on an
          // appointment; on an instant consultation there is no slot, only a
          // person who started waiting at a moment.
          startsAt: (
            row.scheduledAt ??
            row.acceptedAt ??
            row.requestedAt
          ).toISOString(),
          status: appointmentStatusOf(row.status),
          isAnonymous: row.isAnonymous,
          channelId: row.channelId,
          kind: row.scheduledAt ? 'scheduled' : 'instant',
          scheduledAt: row.scheduledAt?.toISOString() ?? null,
          concern: row.concern ?? null,
        };
      }),
    };
  }

  /// The dial on the doctor's home screen.
  ///
  /// Writes `lastSeenAt` alongside the flag, so going online is evidence of the
  /// app being there rather than a claim that outlives it. Matching requires
  /// both — see `ConsultationsService.pushReachableMs`.
  async setPresence(
    user: CurrentAppUser,
    dto: SetPresenceDto,
  ): Promise<{ isOnline: boolean }> {
    const doctor = await this.profileFor(user);

    // Going online is a promise to answer, and only an approved doctor is
    // allowed to make it — matching would skip them anyway, and a dial that
    // says Online while no call can ever arrive is a lie the screen tells.
    if (dto.isOnline && doctor.verification.status !== 'approved') {
      throw new ForbiddenException({
        code: 'not_approved',
        message:
          'You can take consultations once your registration is approved.',
      });
    }

    doctor.availability.isOnline = dto.isOnline;
    doctor.availability.lastSeenAt = new Date();
    await doctor.save();

    this.logger.log(
      `doctor ${doctor.id} went ${dto.isOnline ? 'online' : 'offline'}`,
    );

    return { isOnline: doctor.availability.isOnline };
  }

  // --- The patient-facing directory ------------------------------------------

  /// Approved doctors, for the patient's home feed and the listing screen.
  ///
  /// Only ever approved ones: an unreviewed registration is not a doctor a
  /// patient may book, and filtering in the query rather than after it means a
  /// pending record cannot reach the wire by mistake.
  async directory(query: DirectoryQuery): Promise<ConsultationDoctorJson[]> {
    const filter: Record<string, unknown> = {
      'verification.status': 'approved',
      // Bookable only: a doctor with no valid fee cannot be paid for, so they
      // are not listed until they set one. `$and` because search adds its own
      // `$or` below.
      $and: [hasFeeFilter()],
    };

    if (query.speciality) filter.specialty = query.speciality;

    if (query.search?.trim()) {
      // Escaped before it goes near a regex: a patient typing `(` into a search
      // box should get no results, not a 500 from an invalid pattern.
      const needle = escapeRegExp(query.search.trim());
      filter.$or = [
        { fullName: { $regex: needle, $options: 'i' } },
        { specialty: { $regex: needle, $options: 'i' } },
      ];
    }

    if (query.availableNow) {
      filter['availability.isOnline'] = true;

      const since = ConsultationsService.reachableSince();
      if (since) filter['availability.lastSeenAt'] = { $gte: since };
    }

    const doctors = await this.doctors
      .find(filter)
      // Online first, then best rated. A patient scanning this list is choosing
      // someone to talk to now, so who can actually answer outranks who scored
      // highest six months ago.
      .sort({ 'availability.isOnline': -1, 'rating.average': -1 })
      .limit(Math.min(query.limit ?? 20, 100))
      .exec();

    // Whether each doctor's app is closed doesn't matter here, only whether
    // matching could ring them — the same rule, so the instant list never
    // offers someone who would be skipped once the patient has paid.
    const reachable = await ConsultationsService.reachableDoctorIds(
      doctors,
      this.push,
    );

    return doctors
      .filter((doctor) => !query.availableNow || reachable.has(doctor.id))
      .map((doctor) => toDoctorJson(doctor, reachable));
  }

  async directoryById(id: string): Promise<PublicDoctorProfileJson> {
    const doctor = await this.approvedById(id);

    const consultationsDone = await this.consultations
      .countDocuments({ doctorId: doctor._id, status: 'completed' })
      .exec();

    const reachable = await ConsultationsService.reachableDoctorIds(
      [doctor],
      this.push,
    );

    return {
      ...toDoctorJson(doctor, reachable),
      // One count, on the profile only. The listing renders dozens of rows and
      // must not pay for a count per doctor; a patient reading one profile is
      // reading one row, and "312 consultations" is a figure they can weigh
      // against a star average whose sample size they cannot see.
      consultationsDone,
      city: doctor.city?.trim() || null,
      reviews: await this.reviewsFor(doctor, DoctorsService.profileReviewLimit),
    };
  }

  /// What patients wrote about this doctor, newest first.
  ///
  /// Only rows carrying an actual comment: a rating on its own is already in
  /// the average, and a list of empty five-star rows is a wall of nothing that
  /// pushes the one review with something to say off the screen.
  ///
  /// The reviewer is named by their **consultation**, not by their account: a
  /// patient's own name is not something the directory hands out, and an
  /// anonymous consultation's alias is not either — linking an alias to a
  /// doctor and a date is the one thing anonymity here promises not to do.
  /// `Verified patient` is the honest label, and it is the true one: only a
  /// completed consultation can be rated.
  async reviewsFor(
    doctor: DoctorDoc,
    limit: number,
  ): Promise<DoctorReviewJson[]> {
    const rows = await this.consultations
      .find({
        doctorId: doctor._id,
        rating: { $ne: null },
        feedback: { $nin: [null, ''] },
      })
      .sort({ endedAt: -1, requestedAt: -1 })
      .limit(Math.min(Math.max(limit, 1), 50))
      .exec();

    return rows.map((row) => ({
      id: row.id as string,
      rating: row.rating ?? 0,
      comment: row.feedback ?? '',
      authorName: 'Verified patient',
      mode: row.mode,
      createdAt: (row.endedAt ?? row.requestedAt).toISOString(),
    }));
  }

  /// `GET /doctors/:id/reviews` — the rest of them, for the See all tap.

  /// How long one consultation runs, and therefore how far apart slots start.
  ///
  /// One number, server-side, because it decides both what the patient is
  /// offered and what counts as a clash when the booking is written. Split
  /// across two codebases it would eventually disagree with itself.
  static readonly consultationMinutes = 30;

  /// How many days ahead a patient may book.
  static readonly scheduleHorizonDays = 7;

  /// How long an unpaid booking keeps its slot.
  ///
  /// Matches `RAZORPAY_ORDER_TTL_MINUTES`, because the two are the same
  /// window seen from opposite ends: the order stops being payable and the
  /// slot stops being held. Long enough for a UPI round trip through another
  /// app and a retry; short enough that an abandoned checkout is not a hole in
  /// the doctor's afternoon.
  static readonly holdMinutes = Number(
    process.env.RAZORPAY_ORDER_TTL_MINUTES ?? 20,
  );

  /// Minutes east of UTC the practice keeps its clock on. India by default.
  ///
  /// Explicit rather than inherited from the host, because the host is a VM in
  /// UTC and the practice is not. A doctor's 12:30 is the clock on their wall;
  /// reading the server's calendar publishes it as 18:00, rolls the day over
  /// at 05:30, and answers "has this passed" against a clock nobody is living
  /// by. Override with `CLINIC_UTC_OFFSET_MINUTES` if the practice moves.
  static readonly clinicOffsetMinutes = Number(
    process.env.CLINIC_UTC_OFFSET_MINUTES ?? 330,
  );

  /// `GET /doctors/:id/schedule` — the slots a **patient** may book.
  ///
  /// This is the read the app had no way to make. A doctor's hours were only
  /// ever readable through `/doctors/me/availability`, which is their own
  /// record, so the patient side had nothing to build a grid from and fell back
  /// to invented surgery hours — a doctor could block out Tuesday evenings and
  /// no patient would see any difference.
  ///
  /// Three things are decided here rather than in the app, and each of them is
  /// wrong to decide anywhere else:
  ///
  ///  * **What is already taken.** Only this side can see every patient's
  ///    bookings. A slot held by somebody else comes back `available: false`
  ///    rather than being dropped, so the patient can tell "already gone" from
  ///    "the doctor does not work then".
  ///  * **What counts as now.** `isToday` and the dropping of past slots are
  ///    judged against the server clock. A phone with the wrong date would
  ///    otherwise be offered yesterday.
  ///  * **How long a consultation is.** See [consultationMinutes].
  async scheduleById(id: string, days?: number): Promise<DoctorScheduleJson> {
    const doctor = await this.approvedById(id);
    const horizon = Math.min(
      Math.max(days ?? DoctorsService.scheduleHorizonDays, 1),
      30,
    );

    const availability = doctor.availability;
    const windows = [...(availability?.slots ?? [])].sort(
      (a, b) => a.startMinute - b.startMinute,
    );
    const workingDays = new Set(availability?.days ?? []);

    const offsetMs = DoctorsService.clinicOffsetMinutes * 60_000;
    const nowMs = Date.now();

    // Today *in the clinic's timezone*, not the server's. The box runs on UTC;
    // reading its calendar would put the practice five and a half hours behind
    // itself — a 12:30 window would be published as 18:00, the day would roll
    // over at half past five in the morning, and "has this slot passed" would
    // be answered against the wrong clock. That is exactly the bug where every
    // slot still read as bookable hours after it had gone.
    const clinicNow = new Date(nowMs + offsetMs);
    const year = clinicNow.getUTCFullYear();
    const month = clinicNow.getUTCMonth();
    const day = clinicNow.getUTCDate();

    const horizonEnd = new Date(
      Date.UTC(year, month, day + horizon) - offsetMs,
    );
    const startOfToday = new Date(Date.UTC(year, month, day) - offsetMs);

    // Everything this doctor already has booked in the window, in one read
    // rather than a query per day. `cancelled` and `declined` free the slot
    // again; anything else is someone's appointment.
    //
    // A booking that was never paid for is the exception, and it has to be.
    // The app holds the slot *before* opening checkout, so every abandoned
    // payment — a patient who closed the sheet, lost signal, or chose a UPI app
    // and never came back — leaves a `scheduled` row with no `paidAt` behind
    // it. Counting those as taken means one abandoned checkout removes that
    // time from the doctor's day permanently, including from the patient who
    // abandoned it and would like to try again.
    //
    // So an unpaid hold expires. Inside [holdMinutes] it is somebody's
    // checkout and the slot is theirs; after that it is litter.
    const holdExpiredBefore = new Date(
      nowMs - DoctorsService.holdMinutes * 60_000,
    );

    const booked = await this.consultations
      .find({
        doctorId: doctor._id,
        scheduledAt: { $gte: startOfToday, $lt: horizonEnd },
        status: { $nin: ['cancelled', 'declined', 'completed'] },
        $or: [
          // Paid for: an appointment, whenever it was made.
          { paidAt: { $ne: null } },
          // Confirmed without payment, while payments are off — the same.
          { confirmedAt: { $ne: null } },
          // Not paid for, but recent enough that somebody may still be at the
          // checkout. `requestedAt` rather than `scheduledAt` — the question is
          // when the hold was taken, not when the appointment is for.
          { requestedAt: { $gte: holdExpiredBefore } },
        ],
      })
      .select('scheduledAt')
      .lean()
      .exec();

    const taken = new Set(
      booked
        .map((row) => row.scheduledAt?.getTime())
        .filter((time): time is number => typeof time === 'number'),
    );

    const step = DoctorsService.consultationMinutes;
    const result: DoctorScheduleDayJson[] = [];

    for (let offset = 0; offset < horizon; offset++) {
      // Midnight of this day on the clinic's wall clock, as a real instant.
      const dayStartMs = Date.UTC(year, month, day + offset) - offsetMs;
      const clinicDay = new Date(dayStartMs + offsetMs);

      // `getUTCDay` counts Sunday as 0; WEEKDAYS starts at Monday. Read off the
      // shifted date, so a day is whatever day it is where the doctor is.
      const weekday = WEEKDAYS[(clinicDay.getUTCDay() + 6) % 7];
      if (!workingDays.has(weekday)) continue;

      const slots: DoctorScheduleSlotJson[] = [];

      for (const window of windows) {
        if (window.endMinute <= window.startMinute) continue;

        // The last start that still leaves room for the whole consultation: a
        // slot beginning at the end of a window would overrun hours the doctor
        // never agreed to.
        const lastStart = window.endMinute - step;

        for (
          let minute = window.startMinute;
          minute <= lastStart;
          minute += step
        ) {
          const startsAtMs = dayStartMs + minute * 60_000;

          // Already begun, so it cannot be booked. Compared as instants, which
          // is the one comparison that is timezone-proof.
          if (startsAtMs <= nowMs) continue;

          const hour = Math.floor(minute / 60);
          slots.push({
            time: `${String(hour).padStart(2, '0')}:${String(
              minute % 60,
            ).padStart(2, '0')}`,
            available: !taken.has(startsAtMs),
          });
        }
      }

      if (slots.length === 0) continue;

      slots.sort((a, b) => a.time.localeCompare(b.time));

      result.push({
        date: `${clinicDay.getUTCFullYear()}-${String(
          clinicDay.getUTCMonth() + 1,
        ).padStart(2, '0')}-${String(clinicDay.getUTCDate()).padStart(2, '0')}`,
        isToday: offset === 0,
        slots,
      });
    }

    return { consultationMinutes: step, days: result };
  }

  /// What patients wrote about this doctor, newest first.
  ///
  /// Only rows carrying an actual comment: a rating on its own is already in
  /// the average, and a list of empty five-star rows is a wall of nothing.
  async reviewsById(id: string, limit: number): Promise<DoctorReviewJson[]> {
    const doctor = await this.approvedById(id);
    return this.reviewsFor(doctor, limit);
  }

  /// One approved doctor, or the same 404 a missing one gets.
  /// `GET /doctors/:id/photo` — the photo a patient sees on the doctor's card.
  ///
  /// Approved doctors only, through the same lookup as the profile, so a
  /// pending applicant's face is no more reachable than their name.
  async directoryPhoto(id: string): Promise<StoredDocument | null> {
    const doctor = await this.approvedById(id);

    const key = doctor.photoStorageKey;
    if (!key) return null;

    return this.storage.open(key);
  }

  private async approvedById(id: string): Promise<DoctorDoc> {
    if (!Types.ObjectId.isValid(id)) throw this.doctorNotFound();

    const doctor = await this.doctors.findById(id).exec();

    // The same answer for "no such doctor" and "not approved yet". A directory
    // that distinguishes them is a directory that tells you who has applied.
    if (!doctor || doctor.verification.status !== 'approved') {
      throw this.doctorNotFound();
    }

    return doctor;
  }

  private doctorNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'doctor_missing',
      message: 'That doctor is no longer available.',
    });
  }

  /// The caller's own doctor record, created on first write if they have none.
  ///
  /// Fee and availability are reachable from the doctor's home screen as well
  /// as from the post-approval wizard, so a doctor can arrive at one of them
  /// with no record on file — and answering 404 would strand them on a screen
  /// with no way forward. Creating it here leaves a `draft` record, which the
  /// console's queue filters out, so nothing appears in front of a reviewer
  /// until an application is actually filed.
  ///
  /// Not gated on `user.role`. The role is recorded once, when the account is
  /// created (server/src/routes/auth.js), and never updated — someone who first
  /// signed in through the patient journey is still `patient` afterwards, so
  /// refusing on it would lock out real doctors. `submit` has always created
  /// the record on the same terms; this matches it rather than inventing a
  /// second rule.
  private async profileFor(user: CurrentAppUser): Promise<DoctorDoc> {
    const existing = await this.doctors
      .findOne({ userId: user.objectId })
      .exec();
    if (existing) return withScheduleDefaults(existing);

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
      if (isDuplicateKey(error)) {
        const raced = await this.doctors
          .findOne({ userId: user.objectId })
          .exec();
        if (raced) return raced;
      }
      throw error;
    }

    this.logger.log(`doctor profile created for user ${user.id}`);

    return doctor;
  }

  private async saveBankAccount(
    doctor: DoctorDoc,
    dto: SubmitApplicationDto,
  ): Promise<void> {
    const upi = dto.bankAccount.upiId?.trim();

    await this.bankAccounts
      .findOneAndUpdate(
        { doctorId: doctor._id },
        {
          // Encrypted at rest; see `data-cipher.ts`.
          $set: {
            bankName: encryptText(dto.bankAccount.bankName.trim()),
            accountHolderName: encryptText(
              dto.bankAccount.accountHolderName.trim(),
            ),
            accountNumber: encryptText(dto.bankAccount.accountNumber.trim()),
            routingCode: encryptText(
              dto.bankAccount.routingCode.trim().toUpperCase(),
            ),
            upiId: encryptNullable(upi ? upi : null),
          },
        },
        { upsert: true },
      )
      .exec();
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'application_missing',
      message: 'That application no longer exists.',
    });
  }
}

/// Where the app fetches the signed-in doctor's own avatar from.
///
/// Duplicated as a literal rather than imported from `DoctorPracticeService`,
/// which would make the two services a cycle. It is one string, and the two
/// places that write it are three lines apart in the same module.
const DOCTOR_PHOTO_PATH = '/doctors/me/photo';

/// `Amit Verma` → `Dr. Amit Verma`, and leaves one that already has the title.
///
/// Applied on the way out rather than stored, so the doctor's own profile screen
/// still shows the name they typed and a second registration does not end up
/// with the title twice.
function withTitle(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return 'Doctor';

  return /^dr\.?\s/i.test(trimmed) ? trimmed : `Dr. ${trimmed}`;
}

/// A live consultation as the appointment card reads it.
///
/// `DoctorAppointmentStatus` in the app has three values, and all three are
/// reachable: a call that is ringing or accepted has a patient waiting, one in
/// the room is in progress, and a booking is `confirmed` — agreed for a time,
/// with nobody waiting on anybody until it comes round.
function appointmentStatusOf(status: ConsultationStatus): string {
  if (status === 'in_progress') return 'in_progress';
  // A booking is `confirmed`: agreed, and nobody is waiting on anybody yet.
  // Rendering it as `waiting` is what made a Thursday appointment read as a
  // patient sitting on the line since the moment it was booked.
  if (status === 'scheduled') return 'confirmed';

  return 'waiting';
}

/// Makes a user's search text safe to put inside a regex.
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/// Fills in `fees` and `availability` on a record written before they existed.
///
/// Every doctor already on file predates this schema, and a missing path is not
/// something the write below can assume Mongoose filled in for it — `doctor
/// .fees.video = …` against an absent `fees` throws. Cheap, idempotent, and it
/// only touches the in-memory document; the save that follows persists it.
function withScheduleDefaults(doctor: DoctorDoc): DoctorDoc {
  doctor.fees ??= { video: null, audio: null };
  doctor.availability ??= {
    isOnline: false,
    days: [],
    slots: [],
    updatedAt: null,
    lastSeenAt: null,
  };
  doctor.rating ??= { average: 0, count: 0 };
  doctor.languages ??= [];
  doctor.notifications ??= {
    newConsultations: true,
    chatMessages: true,
    payouts: true,
    platformUpdates: false,
  };

  return doctor;
}

/// Sorted by start, with exact duplicates dropped.
///
/// Sorting is what makes the overlap check a single pass over neighbours; the
/// app sends a `Set`, so a duplicate can only arrive from a client that is not
/// the app, and one is not worth an error the doctor has to act on.
function normaliseSlots(slots: AvailabilityWindowDto[]): AvailabilityWindow[] {
  const seen = new Set<string>();
  const unique: AvailabilityWindow[] = [];

  for (const slot of slots) {
    const key = `${slot.startMinute}-${slot.endMinute}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ startMinute: slot.startMinute, endMinute: slot.endMinute });
  }

  return unique.sort((a, b) => a.startMinute - b.startMinute);
}

/// The empty schedule for a doctor with no record — the same body the app gets
/// for a doctor who has one and has set nothing, so the screen has one case to
/// handle rather than two.
function toAvailabilityJson(doctor: DoctorDoc | null): AvailabilityJson {
  const availability = doctor?.availability;

  return {
    isOnline: availability?.isOnline ?? false,
    days: availability?.days ?? [],
    slots: (availability?.slots ?? []).map((slot) => ({
      startMinute: slot.startMinute,
      endMinute: slot.endMinute,
    })),
  };
}

function toApplicationJson(doctor: DoctorDoc): ApplicationJson {
  return {
    id: doctor.id as string,
    status: doctor.verification.status,
    submittedAt: doctor.verification.submittedAt?.toISOString() ?? null,
    // Carries the reviewer's note for `changes_requested` too. The app maps
    // that status to `draft` and puts the doctor back on the form, where the
    // reason is what tells them what to change.
    rejectionReason: doctor.verification.rejectionReason,
  };
}
