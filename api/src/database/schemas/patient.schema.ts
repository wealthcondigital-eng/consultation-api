import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

/// A patient's profile. The shape in docs/DATA_MODEL.md.
///
/// The field names are snake_case, alone among the collections here, because
/// `PatientProfilePayload` and `PatientDetailsPayload` in the Flutter app
/// already produce those keys and their tests assert them. Storing what arrives
/// keeps the mapping in one place instead of two; normalising the whole API to
/// camelCase is its own commit, app and tests included.
///
/// The phone number is **not** here. It belongs to the verified session and
/// lives on `users`, which is the only place it can be trusted from.
export type Gender = 'female' | 'male' | 'other' | 'undisclosed';

export type BloodGroup =
  | 'a_positive'
  | 'a_negative'
  | 'b_positive'
  | 'b_negative'
  | 'ab_positive'
  | 'ab_negative'
  | 'o_positive'
  | 'o_negative';

export const GENDERS: readonly Gender[] = ['female', 'male', 'other', 'undisclosed'];

export const BLOOD_GROUPS: readonly BloodGroup[] = [
  'a_positive',
  'a_negative',
  'b_positive',
  'b_negative',
  'ab_positive',
  'ab_negative',
  'o_positive',
  'o_negative',
];

/// A patient's own account of their health, as they keep it on the profile
/// screen.
///
/// Four lists and a free-text note, rather than a clinical record: this is
/// what the *patient* types, and it is shown to the doctor as context at the
/// start of a consultation. Nothing here is a diagnosis, and nothing a doctor
/// writes lands in it — a prescription belongs to the consultation that
/// produced it, not to a field the patient can edit afterwards.
///
/// `updated_at` is kept because the summary line quotes it. A list of
/// conditions with no date on it is a list nobody knows whether to trust.
@Schema({ _id: false })
export class PatientMedicalHistory {
  @Prop({ type: [String], default: [] })
  conditions!: string[];

  @Prop({ type: [String], default: [] })
  medications!: string[];

  @Prop({ type: [String], default: [] })
  allergies!: string[];

  @Prop({ type: [String], default: [] })
  surgeries!: string[];

  @Prop({ type: String, default: null })
  notes!: string | null;

  @Prop({ type: Date, default: null })
  updated_at!: Date | null;
}

/// What the patient agrees to be contacted about.
///
/// Defaulted to on for the two that are about a consultation they asked for,
/// and off for marketing. A preference nobody set should be the one the person
/// would have chosen, and nobody opts into promotions by accident.
@Schema({ _id: false })
export class PatientNotificationPreferences {
  @Prop({ type: Boolean, default: true })
  consultationReminders!: boolean;

  @Prop({ type: Boolean, default: true })
  chatMessages!: boolean;

  @Prop({ type: Boolean, default: false })
  promotions!: boolean;

  @Prop({ type: Boolean, default: false })
  emailUpdates!: boolean;
}

/// One report a patient has uploaded — a scan, a lab result, a prescription.
///
/// A sub-document rather than its own collection, for the same reason a
/// doctor's certificates are: the list is short, it is always read with the
/// patient, and it is never queried across patients. A separate collection
/// would be a join for every profile read and a second place to remember when
/// an account is deleted.
@Schema({ _id: true, timestamps: false })
export class PatientReport {
  /// What the patient called it — `Blood test, March` — or the file name when
  /// they did not bother. The only thing that tells two scans apart in a list.
  @Prop({ type: String, required: true, trim: true })
  title!: string;

  /// The **key** in the document store, never a URL. Same rule as
  /// `photo_storage_key` and `DoctorDocument.storageKey`.
  @Prop({ type: String, required: true })
  storageKey!: string;

  @Prop({ type: String, required: true })
  fileName!: string;

  @Prop({ type: String, required: true })
  mimeType!: string;

  @Prop({ type: Number, required: true })
  sizeBytes!: number;

  @Prop({ type: Date, default: Date.now })
  uploadedAt!: Date;
}

export const PatientReportSchema = SchemaFactory.createForClass(PatientReport);

// Directly on the class, and it must stay there. It once sat above
// `PatientReport` after that class was inserted between the two — which left
// `Patient` undecorated, gave it a schema with no paths, and made Mongoose drop
// every field on save while each write still echoed the values back.
@Schema({ collection: 'patients', timestamps: true })
export class Patient {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, unique: true })
  userId!: Types.ObjectId;

  /// Same trap as `Doctor.fullName`: mongoose's required validator rejects an
  /// empty string, so `required: true` with `default: ''` makes the default
  /// itself invalid and any create-before-asking path throws. The name is
  /// required by the *form* (`SavePatientProfileDto`), which is where a person
  /// is actually asked for it.
  @Prop({ type: String, trim: true, default: '' })
  full_name!: string;

  @Prop({ type: String, default: null, trim: true, lowercase: true })
  email!: string | null;

  @Prop({ type: String, default: null })
  photo_url!: string | null;

  /// A calendar day, stored as one. Onboarding does not ask for it — it stays
  /// null until the patient supplies a real date on the edit form.
  @Prop({ type: Date, default: null })
  date_of_birth!: Date | null;

  /// Onboarding asks an age, not a date. Kept with *when* it was reported so a
  /// reader can age it forward rather than quoting a number that silently went
  /// stale — a 34-year-old recorded in 2026 is not 34 in 2031.
  @Prop({ type: Number, default: null, min: 0, max: 130 })
  reported_age!: number | null;

  @Prop({ type: Date, default: null })
  reported_age_at!: Date | null;

  @Prop({ type: String, enum: [...GENDERS, null], default: null })
  gender!: Gender | null;

  @Prop({ type: String, enum: [...BLOOD_GROUPS, null], default: null })
  blood_group!: BloodGroup | null;

  /// Where the avatar's bytes are, in the same store a doctor's certificate
  /// goes to. The **key**, never a URL: a stored URL either expires and breaks
  /// or does not expire and is a permanent leak, which is the rule
  /// `DoctorDocument.storageKey` already follows.
  ///
  /// `photo_url` beside it is the app-facing path the API serves the bytes on,
  /// derived from this on the way out rather than stored twice.
  @Prop({ type: String, default: null })
  photo_storage_key!: string | null;

  @Prop({
    type: PatientMedicalHistory,
    default: () => ({
      conditions: [],
      medications: [],
      allergies: [],
      surgeries: [],
      notes: null,
      updated_at: null,
    }),
  })
  medical_history!: PatientMedicalHistory;

  /// Reports the patient has uploaded, newest first is the screen's job rather
  /// than the schema's.
  ///
  /// Capped in the service rather than here: Mongo has no array-length
  /// constraint worth relying on, and the limit is a product decision that
  /// wants an error message attached to it.
  @Prop({ type: [PatientReportSchema], default: [] })
  reports!: PatientReport[];

  @Prop({
    type: PatientNotificationPreferences,
    default: () => ({
      consultationReminders: true,
      chatMessages: true,
      promotions: false,
      emailUpdates: false,
    }),
  })
  notification_preferences!: PatientNotificationPreferences;

  /// Timestamps, not booleans: the DPDP Act 2023 expects a record of *when*
  /// consent was given. Append-only in practice — `PatientsService` never
  /// rewrites a stamp that is already set, and the edit form cannot reach them.
  @Prop({ type: Date, default: null })
  data_processing_consent_at!: Date | null;

  @Prop({ type: Date, default: null })
  terms_accepted_at!: Date | null;
}

export type PatientDoc = HydratedDocument<Patient>;
export const PatientSchema = SchemaFactory.createForClass(Patient);
