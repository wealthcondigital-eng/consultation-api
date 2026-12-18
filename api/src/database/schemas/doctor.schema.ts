import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

/// A doctor's registration and the documents backing it.
///
/// The shape in docs/DATA_MODEL.md. Documents are **embedded** rather than a
/// separate collection: it is a bounded set — four types — it is always wanted
/// alongside the profile, and it loads in one read.
///
/// Two things the deleted Postgres schema enforced are re-implemented here,
/// because Mongo will not do it for us:
///
///  * a rejection cannot be saved without a reason (`rejection_needs_a_reason`)
///  * two doctors cannot share a council registration, and unfinished drafts
///    with no number must not collide with each other (a *sparse* unique index)

export type ApplicationStatus =
  | 'draft'
  | 'under_review'
  | 'changes_requested'
  | 'approved'
  | 'rejected';

/// `certificate` is the open-ended one: anything a doctor adds to their own
/// profile *after* registration — a fellowship, a diploma, a specialist board.
/// The other four are the registration's own paperwork, filed once and fixed,
/// which is why they are named individually and this one is not.
export type DocumentType =
  | 'degree'
  | 'registration'
  | 'id_proof'
  | 'photo'
  | 'certificate';
export type DocumentDecision = 'pending' | 'accepted' | 'rejected';
export type DocumentSource = 'scan' | 'gallery';

/// What a registration cannot be approved without.
///
/// One document: the medical certificate the doctor attaches on the onboarding
/// form. It was three — degree, council registration and photo ID — and that
/// was a rule no applicant could ever satisfy, because the app collects a
/// single `MedicalCertificate` and has no field for the other two. A required
/// list longer than what can be supplied does not raise the bar, it closes the
/// queue: every application sat blocked on documents that had no way in.
///
/// Widen this again only alongside the form that collects them. `registration`,
/// `id_proof` and `photo` stay in `DocumentType` for exactly that reason — the
/// schema can already hold them.
export const REQUIRED_DOCUMENTS: readonly DocumentType[] = ['degree'];

@Schema({ _id: false })
export class DocumentReview {
  @Prop({ required: true, enum: ['pending', 'accepted', 'rejected'], default: 'pending' })
  decision!: DocumentDecision;

  @Prop({ type: String, default: null })
  note!: string | null;

  /// Denormalised alongside the id so the audit trail stays readable after an
  /// administrator leaves and their record is deactivated.
  @Prop({ type: Types.ObjectId, ref: 'AdminUser', default: null })
  reviewedBy!: Types.ObjectId | null;

  @Prop({ type: String, default: null })
  reviewedByName!: string | null;

  @Prop({ type: Date, default: null })
  reviewedAt!: Date | null;
}

@Schema()
export class DoctorDocument {
  @Prop({
    required: true,
    enum: ['degree', 'registration', 'id_proof', 'photo', 'certificate'],
  })
  type!: DocumentType;

  /// What the doctor calls this, e.g. `Fellowship in Interventional
  /// Cardiology`. Null on the registration's own documents, whose type is
  /// their name.
  ///
  /// This is the string patients see once a reviewer accepts the document — the
  /// file itself never leaves the private bucket. A title with no accepted
  /// document behind it is a claim nobody checked, which is exactly what the
  /// review exists to prevent, so the two travel together on one record.
  @Prop({ type: String, default: null })
  title!: string | null;

  /// The object key in the private bucket. Never a URL: a stored URL either
  /// expires and breaks, or does not expire and is a permanent leak.
  @Prop({ required: true })
  storageKey!: string;

  @Prop({ required: true })
  fileName!: string;

  @Prop({ required: true, min: 1 })
  sizeBytes!: number;

  @Prop({ required: true })
  mimeType!: string;

  @Prop({ required: true, enum: ['scan', 'gallery'] })
  source!: DocumentSource;

  @Prop({ required: true, default: () => new Date() })
  uploadedAt!: Date;

  @Prop({ type: DocumentReview, default: () => ({ decision: 'pending' }) })
  review!: DocumentReview;
}

@Schema({ _id: false })
export class Verification {
  @Prop({
    required: true,
    enum: ['draft', 'under_review', 'changes_requested', 'approved', 'rejected'],
    default: 'draft',
  })
  status!: ApplicationStatus;

  @Prop({ type: Date, default: null })
  submittedAt!: Date | null;

  @Prop({ type: Date, default: null })
  reviewedAt!: Date | null;

  @Prop({ type: Types.ObjectId, ref: 'AdminUser', default: null })
  reviewedBy!: Types.ObjectId | null;

  @Prop({ type: String, default: null })
  reviewedByName!: string | null;

  @Prop({ type: String, default: null })
  rejectionReason!: string | null;
}

export type Weekday =
  | 'monday'
  | 'tuesday'
  | 'wednesday'
  | 'thursday'
  | 'friday'
  | 'saturday'
  | 'sunday';

/// Matches the `Weekday` enum's `name` in the Flutter app, which is what goes
/// on the wire. Exported so the DTO validates against one list rather than a
/// second copy that can drift.
export const WEEKDAYS: readonly Weekday[] = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
];

/// One window a doctor takes consultations in.
///
/// Minutes since midnight rather than `HH:mm` or a `Date`, because that is what
/// the app already speaks — `ClockTime.minutesSinceMidnight` in
/// `doctor_availability.dart` — and because it carries no timezone. A doctor's
/// 9 AM is the clock on their wall; storing it as an instant would make it
/// drift the moment anything converted it.
@Schema({ _id: false })
export class AvailabilityWindow {
  @Prop({ required: true, min: 0, max: 1439 })
  startMinute!: number;

  /// 1440 is midnight at the end of the day, so a window may run to it.
  @Prop({ required: true, min: 1, max: 1440 })
  endMinute!: number;
}

/// When a doctor takes consultations. The shape `DoctorAvailability` reads.
@Schema({ _id: false })
export class Availability {
  @Prop({ type: Boolean, default: false })
  isOnline!: boolean;

  @Prop({ type: [String], enum: WEEKDAYS, default: [] })
  days!: Weekday[];

  @Prop({ type: [AvailabilityWindow], default: [] })
  slots!: AvailabilityWindow[];

  /// Distinct from the document's own `updatedAt`, which moves for any edit.
  /// This one answers "when did this doctor last confirm their hours", which is
  /// what a stale schedule is judged against.
  @Prop({ type: Date, default: null })
  updatedAt!: Date | null;

  /// When this doctor's app last said it was there.
  ///
  /// `isOnline` alone is a promise nobody keeps: a doctor who force-quits or
  /// loses signal stays flagged online forever, and matching would keep ringing
  /// a phone that is not listening. Every presence write and every poll for an
  /// incoming call refreshes this, and the matcher requires it to be recent —
  /// so going offline is the default rather than something that has to be
  /// remembered on the way out.
  @Prop({ type: Date, default: null })
  lastSeenAt!: Date | null;
}

/// A doctor's running average, denormalised.
///
/// Computed from `consultations.rating` and written on each new rating rather
/// than aggregated per read: the patient home screen lists doctors, and an
/// aggregation over every consultation ever, per doctor, per listing, is a
/// price paid on the most-visited screen in the app for a number that changes
/// a few times a day.
@Schema({ _id: false })
export class DoctorRating {
  @Prop({ type: Number, default: 0, min: 0, max: 5 })
  average!: number;

  @Prop({ type: Number, default: 0, min: 0 })
  count!: number;
}

/// What the doctor charges, in whole rupees.
///
/// Null until they choose on the practice-setup screen, and deliberately not
/// defaulted to the platform's suggestion: a default written into the record is
/// indistinguishable from a price the doctor actually picked, and the two mean
/// different things to whoever bills against them.
@Schema({ _id: false })
export class ConsultationFees {
  // `min: 1`, not 0: zero is not a fee — see `common/consultation-fee.ts`.
  // The last line of defence behind the DTO, for any write that skips it.
  @Prop({ type: Number, default: null, min: 1, max: 100000 })
  video!: number | null;

  @Prop({ type: Number, default: null, min: 1, max: 100000 })
  audio!: number | null;
}

/// What a doctor agrees to be pinged about.
///
/// `newConsultations` is the one that matters: a doctor who turns it off has
/// asked not to be rung, and the matcher reads it — turning it into presence
/// rather than a decoration, which is the difference between a settings screen
/// that works and one that lies.
@Schema({ _id: false })
export class DoctorNotificationPreferences {
  @Prop({ type: Boolean, default: true })
  newConsultations!: boolean;

  @Prop({ type: Boolean, default: true })
  chatMessages!: boolean;

  @Prop({ type: Boolean, default: true })
  payouts!: boolean;

  @Prop({ type: Boolean, default: false })
  platformUpdates!: boolean;
}

@Schema({ collection: 'doctors', timestamps: true })
export class Doctor {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, unique: true })
  userId!: Types.ObjectId;

  /// Empty until the doctor fills in the registration form.
  ///
  /// **Not** `required`. Mongoose's required validator rejects an empty string,
  /// so `required: true` alongside `default: ''` is self-contradictory — the
  /// default is itself invalid, and any code path that creates a record before
  /// asking for a name fails validation. That is exactly what happened when the
  /// dashboard started creating the record on first read: every doctor got
  /// "Something went wrong" from a 500.
  ///
  /// A name is still mandatory to *file* an application — enforced by
  /// `SubmitApplicationDto` (`@MinLength(3)`), which is where the requirement
  /// belongs, because that is the moment a name has to exist.
  @Prop({ type: String, default: '' })
  fullName!: string;

  @Prop({ type: String, default: null })
  phone!: string | null;

  @Prop({ type: String, default: null })
  email!: string | null;

  @Prop({ type: String, default: null })
  medicalDegree!: string | null;

  @Prop({ type: String, default: null })
  registrationNumber!: string | null;

  @Prop({ type: String, default: null })
  specialty!: string | null;

  @Prop({ type: String, default: null })
  state!: string | null;

  @Prop({ type: String, default: null })
  city!: string | null;

  @Prop({ type: Number, default: null, min: 0, max: 70 })
  yearsOfExperience!: number | null;

  /// A short self-description, shown to patients on the listing. The doctor's
  /// own words — the review checks credentials, not prose.
  @Prop({ type: String, default: null })
  bio!: string | null;

  /// What the doctor can consult in. Free-form strings rather than an enum:
  /// India has twenty-two scheduled languages and a fixed list would be wrong
  /// on the first day.
  @Prop({ type: [String], default: [] })
  languages!: string[];

  /// The avatar's key in the document store. Same rule as
  /// `DoctorDocument.storageKey`: a key, never a URL.
  @Prop({ type: String, default: null })
  photoStorageKey!: string | null;

  @Prop({
    type: DoctorNotificationPreferences,
    default: () => ({
      newConsultations: true,
      chatMessages: true,
      payouts: true,
      platformUpdates: false,
    }),
  })
  notifications!: DoctorNotificationPreferences;

  /// Which fields were read off the certificate rather than typed by hand.
  /// Matches `DoctorCredentialField` in the Flutter app; drives the ticks.
  @Prop({ type: [String], default: [] })
  verifiedFields!: string[];

  @Prop({ type: [DoctorDocument], default: [] })
  documents!: DoctorDocument[];

  /// Set on the practice-setup screen, after approval.
  @Prop({
    type: ConsultationFees,
    default: () => ({ video: null, audio: null }),
  })
  fees!: ConsultationFees;

  /// Set on the set-availability screen, and editable from the doctor's home
  /// screen afterwards.
  @Prop({
    type: Availability,
    default: () => ({
      isOnline: false,
      days: [],
      slots: [],
      updatedAt: null,
      lastSeenAt: null,
    }),
  })
  availability!: Availability;

  /// What patients have rated this doctor. Zero until the first rating, which
  /// the listing shows as an unrated doctor rather than a bad one.
  @Prop({ type: DoctorRating, default: () => ({ average: 0, count: 0 }) })
  rating!: DoctorRating;

  @Prop({ type: Verification, default: () => ({ status: 'draft' }) })
  verification!: Verification;
}

export type DoctorDoc = HydratedDocument<Doctor>;

export const DoctorSchema = SchemaFactory.createForClass(Doctor);

// The queue reads by status, oldest first. Without this it is a collection scan
// on every load of the console's main screen.
DoctorSchema.index({ 'verification.status': 1, 'verification.submittedAt': 1 });

// Partial rather than plain unique, so the many drafts with a null number do not
// collide with each other — the same reason the Postgres index was partial.
DoctorSchema.index(
  { registrationNumber: 1 },
  { unique: true, partialFilterExpression: { registrationNumber: { $type: 'string' } } },
);

/// A rejection the doctor cannot act on is a dead end. Enforced here rather
/// than only in the service, so no code path can write one.
DoctorSchema.pre('validate', function (next) {
  const status = this.verification?.status;
  const reason = this.verification?.rejectionReason;

  if ((status === 'rejected' || status === 'changes_requested') && !reason) {
    next(new Error('A rejection needs a reason the doctor can act on.'));
    return;
  }

  next();
});
