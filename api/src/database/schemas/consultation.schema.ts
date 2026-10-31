import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

/// One instant consultation, from the moment a patient asks for a doctor to the
/// moment the call ends.
///
/// This is the record that makes a patient and a doctor end up in the same
/// WebRTC room. The app used to hard-code `channelId: 'consult-room-1'` on both
/// home screens, which "worked" only because every call in the world was that
/// one room. The channel is minted here instead, once per consultation, and
/// handed to both sides — so two calls at the same time are two rooms, and
/// neither party gets to name the room the other is in.
///
/// Signalling itself is not here. SDP and ICE stay on the Express service's
/// `/call/*` routes, which already work; this record only decides *who* is in
/// the room, and answers "is it my turn to dial".

export type ConsultationMode = 'video' | 'audio';

export const CONSULTATION_MODES: readonly ConsultationMode[] = [
  'video',
  'audio',
];

/// The life of a request, and the only states either app has to render.
///
///  * `searching`  — filed, no doctor attached yet. Every patient poll retries
///                   the match, so an empty queue resolves as soon as a doctor
///                   comes online rather than needing a new request.
///  * `ringing`    — offered to one doctor, waiting on them.
///  * `accepted`   — the doctor said yes. Both sides now hold the channel.
///  * `in_progress`— someone has actually joined the room.
///  * `completed`  — ended normally, by either side.
///  * `cancelled`  — the patient withdrew before it connected.
///  * `expired`    — nobody took it in time. Distinct from `cancelled` because
///                   one is the patient's decision and the other is ours, and
///                   they read differently to whoever is looking at why a
///                   consultation never happened.
///  * `scheduled`   — booked for a time in the future. Nobody is waiting and
///                   nobody is being rung; it becomes a call when its time
///                   comes and one of the two joins.
export type ConsultationStatus =
  | 'scheduled'
  | 'searching'
  | 'ringing'
  | 'accepted'
  | 'in_progress'
  | 'completed'
  | 'cancelled'
  | 'expired';

/// Statuses in which a doctor is occupied and must not be offered another
/// request. Exported because the matcher and the dashboard both need the same
/// definition of "busy", and two copies would drift.
export const LIVE_STATUSES: readonly ConsultationStatus[] = [
  'ringing',
  'accepted',
  'in_progress',
];

/// Everything still ahead of whoever is looking at it: a booking in the diary,
/// a request in the queue, and a call already under way. What the `upcoming`
/// filter on both appointment lists selects.
///
/// Separate from `LIVE_STATUSES` rather than folded into it, and the separation
/// is the point: `scheduled` must never read as *busy*. A doctor with an
/// appointment on Thursday is free to take a call now, and a patient with one
/// is not barred from asking for a doctor today — both of which is what merging
/// the two lists would break.
export const UPCOMING_STATUSES: readonly ConsultationStatus[] = [
  'scheduled',
  'searching',
  ...LIVE_STATUSES,
];

/// The three that have stopped. The `past` filter, and the complement of
/// `UPCOMING_STATUSES` — declared once so the two lists cannot drift into
/// overlapping or, worse, into leaving a status in neither.
export const FINISHED_STATUSES: readonly ConsultationStatus[] = [
  'completed',
  'cancelled',
  'expired',
];

export type ConsultationParty = 'patient' | 'doctor' | 'system';

@Schema({ collection: 'consultations', timestamps: true })
export class Consultation {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  patientUserId!: Types.ObjectId;

  /// Denormalised at request time so the doctor's screen names the patient
  /// without a second read, and so an anonymous alias is fixed at the moment it
  /// was chosen rather than re-derived later.
  @Prop({ type: String, default: '' })
  patientName!: string;

  /// The doctor sees an alias and nothing else. Carried on the record rather
  /// than inferred, because the honest answer to "was this anonymous" has to
  /// survive the patient later filling in their profile.
  @Prop({ type: Boolean, default: false })
  isAnonymous!: boolean;

  /// The patient agreed to have this call recorded on their phone.
  ///
  /// Fixed at request time and never true on an anonymous consultation,
  /// whatever the client sent: a recording of a call whose whole point was
  /// not being identified would be the identifying record. The doctor's app
  /// reads it to show that the call is being recorded, and `POST /recordings`
  /// refuses a consultation without it.
  @Prop({ type: Boolean, default: false })
  recordingConsent!: boolean;

  @Prop({ type: Types.ObjectId, ref: 'Doctor', default: null })
  doctorId!: Types.ObjectId | null;

  /// The doctor's **user** id as well as their doctor id. The doctor's app
  /// authenticates as a user, so this is what its polling matches on; keeping
  /// both saves a lookup on the hottest route in the flow.
  @Prop({ type: Types.ObjectId, ref: 'User', default: null })
  doctorUserId!: Types.ObjectId | null;

  @Prop({ required: true, enum: CONSULTATION_MODES })
  mode!: ConsultationMode;

  @Prop({
    required: true,
    enum: [
      'scheduled',
      'searching',
      'ringing',
      'accepted',
      'in_progress',
      'completed',
      'cancelled',
      'expired',
    ],
    default: 'searching',
  })
  status!: ConsultationStatus;

  /// The WebRTC room. Minted with the record and never reused.
  @Prop({ required: true, unique: true })
  channelId!: string;

  /// What the patient asked for, when they came in through a speciality tile.
  /// Null means "anyone", which is what "Consult Now" sends.
  @Prop({ type: String, default: null })
  speciality!: string | null;

  /// The one doctor this request is for, when the patient picked a name off a
  /// listing. Binding: matching offers it to them and nobody else, and it times
  /// out rather than being handed to a stranger the patient did not choose.
  /// Distinct from `doctorId`, which is who is being rung *now* and is cleared
  /// on a decline.
  @Prop({ type: Types.ObjectId, ref: 'Doctor', default: null })
  requestedDoctorId!: Types.ObjectId | null;

  /// What this consultation costs, snapshotted at the moment a doctor accepted.
  /// Read off the doctor's record then rather than at billing time: a doctor who
  /// raises their fee tomorrow has not raised the price of today's call.
  @Prop({ type: Number, default: null })
  fee!: number | null;

  /// What the patient typed on the way in — their concern, in their words.
  ///
  /// On the record rather than in a first chat message, because the doctor has
  /// to read it *before* deciding to answer: on an anonymous consultation it is
  /// the only thing they know about the person calling, and "accept or decline"
  /// with nothing to go on is not a decision. Shown on the incoming-call sheet,
  /// on the appointment card and on the call screen.
  @Prop({ type: String, default: null })
  concern!: string | null;

  /// When a booked consultation is due. Null on an instant one, which happens
  /// the moment a doctor answers and has no appointment time to get wrong.
  ///
  /// The presence of this — rather than a separate `kind` column — is what
  /// makes a row a booking. One field to write and one to read, so a row can
  /// never claim to be scheduled without saying when.
  @Prop({ type: Date, default: null })
  scheduledAt!: Date | null;

  /// When this consultation was paid for, and what paid for it.
  ///
  /// Two fields rather than a boolean, because "is it paid" and "which payment"
  /// are asked by different people: the doctor's dashboard needs the first to
  /// tell a held slot from a booked one, and support needs the second to answer
  /// why a patient was charged. A held slot and a paid appointment are the same
  /// row without these, which is how a patient who abandoned checkout ends up
  /// occupying three o'clock on a Thursday.
  ///
  /// Null on a consultation booked before payments were wired up, and null
  /// while a slot is held during checkout — the app releases such a hold when
  /// the sheet is dismissed, and the webhook fills this in when it is not.
  @Prop({ type: Date, default: null })
  paidAt!: Date | null;

  /// When a booking was confirmed **without** payment — set at booking time
  /// while payments are switched off (`PAYMENTS_ENABLED` not `true`).
  ///
  /// A booking with this set holds its slot exactly as a paid one does. Its own
  /// field rather than a fake `paidAt`, so a receipt never claims money moved
  /// that did not, and so turning payments back on needs no data clean-up.
  @Prop({ type: Date, default: null })
  confirmedAt!: Date | null;

  @Prop({ type: Types.ObjectId, ref: 'Payment', default: null })
  paymentId!: Types.ObjectId | null;

  @Prop({ type: Date, default: () => new Date() })
  requestedAt!: Date;

  @Prop({ type: Date, default: null })
  ringingAt!: Date | null;

  @Prop({ type: Date, default: null })
  acceptedAt!: Date | null;

  @Prop({ type: Date, default: null })
  startedAt!: Date | null;

  /// When the two phones were actually connected — the first moment either
  /// reported media flowing. `startedAt` is when someone opened the call
  /// screen, which can be well before the other side picks up; the call's
  /// duration is counted from here, so the timer starts at 00:00 on connect
  /// rather than already showing the ringing time.
  @Prop({ type: Date, default: null })
  connectedAt!: Date | null;

  @Prop({ type: Date, default: null })
  endedAt!: Date | null;

  @Prop({ type: String, enum: ['patient', 'doctor', 'system', null], default: null })
  endedBy!: ConsultationParty | null;

  /// Doctors who have already turned this request down, or let it ring out.
  ///
  /// The request goes back to `searching` after a decline, and this is what
  /// stops it being offered straight back to the same doctor — which would be
  /// an infinite loop between one busy doctor and one waiting patient.
  @Prop({ type: [Types.ObjectId], ref: 'Doctor', default: [] })
  declinedBy!: Types.ObjectId[];

  @Prop({ type: Number, default: null, min: 1, max: 5 })
  rating!: number | null;

  @Prop({ type: String, default: null })
  feedback!: string | null;

  /// How the *call* was, as distinct from how the doctor was.
  ///
  /// Kept apart from `rating` because they answer different questions and only
  /// one of them is the doctor's fault. A dropped call is a platform problem,
  /// and folding it into the doctor's average would charge them for our
  /// network — which is why `rating` alone feeds `DoctorRating`.
  @Prop({ type: Number, default: null, min: 1, max: 5 })
  callQuality!: number | null;

  /// The chips the patient tapped — `Good Listener`, `Professional`. Stored as
  /// the labels themselves rather than as codes: they are presentation the app
  /// owns, and a code table here would be a second place to change every time
  /// one is reworded.
  @Prop({ type: [String], default: [] })
  feedbackTags!: string[];
}

export type ConsultationDoc = HydratedDocument<Consultation>;

export const ConsultationSchema = SchemaFactory.createForClass(Consultation);

// The doctor's incoming-call poll: "anything ringing for me right now". The
// hottest query in the app — every online doctor runs it every few seconds.
ConsultationSchema.index({ doctorUserId: 1, status: 1 });

// The patient's own history, newest first, and the dashboard's "today" reads.
ConsultationSchema.index({ patientUserId: 1, requestedAt: -1 });
ConsultationSchema.index({ doctorId: 1, requestedAt: -1 });

// Sweeping requests that have been waiting too long.
ConsultationSchema.index({ status: 1, requestedAt: 1 });

// The diary: bookings in the order they come up, which is what the doctor's
// dashboard reads and what a double-booking check has to scan.
ConsultationSchema.index({ doctorId: 1, scheduledAt: 1 });
ConsultationSchema.index({ patientUserId: 1, scheduledAt: 1 });
