import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { createHash, randomUUID } from 'node:crypto';
import { Model, Types } from 'mongoose';

import type { CurrentAppUser } from '@/common/auth/app-jwt.guard';
import {
  Consultation,
  LIVE_STATUSES,
  type ConsultationDoc,
  type ConsultationMode,
} from '@/database/schemas/consultation.schema';
import { Doctor, type DoctorDoc } from '@/database/schemas/doctor.schema';
import { Patient, type PatientDoc } from '@/database/schemas/patient.schema';
import { Payment, type PaymentDoc } from '@/database/schemas/payment.schema';

import { refuseOwnDoctorProfile } from './own-doctor-profile';
import type { PostSignalDto } from './dto/post-signal.dto';
import type { RequestConsultationDto } from './dto/request-consultation.dto';
import type { RateConsultationDto } from './dto/rate-consultation.dto';
import type { ScheduleConsultationDto } from './dto/schedule-consultation.dto';
import {
  SignallingService,
  type IceServer,
  type SignalInbox,
} from './signalling.service';
import { paymentsEnabledFromEnv } from '@/common/payments-enabled';
import { NotificationsService } from '@/notifications/notifications.service';
import { PaymentsService } from '@/payments/payments.service';
import { PushService, type CallEndReason } from '@/push/push.service';
import { feeForMode, hasFeeFilter } from '../common/consultation-fee';

/// One doctor as either side needs to see them mid-consultation. Matches the
/// `Doctor` entity in the Flutter app, which is what the call screen renders.
export interface ConsultationDoctorJson {
  id: string;
  name: string;
  speciality: string;
  yearsOfExperience: number;
  rating: number;
  /// How many ratings `rating` is an average of. Four-point-nine out of three
  /// reviews and out of three hundred are different claims, and a star with no
  /// count behind it lets a listing make the second on the first's evidence.
  reviewCount: number;
  consultationFee: number;
  audioConsultationFee: number | null;
  isVerified: boolean;
  isAvailableNow: boolean;
  /// The doctor's own description of their practice. Null until they write one.
  about: string | null;
  /// What they consult in.
  languages: string[];
  /// Their degree, plus every certificate a reviewer has **accepted**.
  ///
  /// Pending and rejected ones are absent, which is the guarantee the review
  /// exists for: nothing on a doctor's public profile got there by being typed.
  /// Their own credentials screen is where the pending ones are shown.
  qualifications: string[];
  /// Where a patient fetches the doctor's photo, or null when they have not
  /// added one. The `?v=` changes with the photo so the app reloads it; the
  /// route ignores it.
  photoUrl: string | null;
}

/// What both apps poll. One shape for both audiences on purpose: the patient
/// and the doctor are looking at the same consultation, and a second shape
/// would be a second thing to keep in step with the call screen.
export interface ConsultationJson {
  id: string;
  status: string;
  mode: ConsultationMode;
  channelId: string;
  /// Who this caller is in the room. The two peers must not send the same
  /// value — the signalling store tells an offer from its own echo by comparing
  /// senders, so one identity for both would leave each side talking to itself.
  peerId: string;
  /// True for the side that creates the WebRTC offer. Exactly one of the two
  /// gets it, decided here rather than by whichever screen opened first.
  isCaller: boolean;
  patientName: string;
  isAnonymous: boolean;
  /// The patient's phone is recording this call, with their consent. The
  /// doctor's call screen shows a "Recording" badge off it.
  recordingConsent: boolean;
  /// `instant` or `scheduled`. Derived from `scheduledAt` rather than stored,
  /// so the two can never disagree — see the field's comment on the schema.
  kind: 'instant' | 'scheduled';
  /// When a booking is due, and null on an instant consultation.
  scheduledAt: string | null;
  /// What the patient wrote on the way in. The doctor reads it before deciding
  /// whether to answer, which is why it is on the poll both sides already make
  /// rather than behind a second request.
  concern: string | null;
  doctor: ConsultationDoctorJson | null;
  fee: number | null;
  requestedAt: string;
  acceptedAt: string | null;
  /// When someone first joined the room. What the on-screen call timer counts
  /// from, so the two phones show the same number rather than each counting
  /// from the moment its own screen happened to open.
  startedAt: string | null;
  /// When the call actually connected. The duration counts from here — null
  /// until a phone reports media flowing.
  connectedAt: string | null;
  endedAt: string | null;
  /// How long the call has been running, per the server's clock. Sent as well
  /// as `startedAt` so a phone with a wrong clock still shows the right
  /// duration — it ticks locally from this and re-anchors on the next poll.
  durationSeconds: number;
  /// The server's `now`, for the same reason.
  serverTime: string;
  rating: number | null;
}

@Injectable()
export class ConsultationsService {
  /// How long an unpaid booking keeps its slot.
  ///
  /// Kept in step with `DoctorsService.holdMinutes` through the same
  /// environment variable, because the grid and the booking have to agree
  /// about what "taken" means or one of them is lying to the patient.
  static readonly holdMinutes = Number(
    process.env.RAZORPAY_ORDER_TTL_MINUTES ?? 20,
  );

  /// Whether a booking has to be paid for before it counts.
  ///
  /// **On unless `PAYMENTS_ENABLED=false`.** On, a booking is a 20-minute hold
  /// and nobody is told anything until `PaymentsService.markConsultationPaid`
  /// confirms the money — that is where "Consultation booked" is sent from.
  /// Off (payments paused), a booking is confirmed the moment it is made: it
  /// holds its slot for good (`confirmedAt`) and both sides are told at once.
  ///
  /// On by default because the app charges by default. This used to be off
  /// unless the variable said `true`, so an .env that simply lacked the line
  /// confirmed and announced every booking the instant the slot was held —
  /// while the app went on to open Razorpay for a booking already "booked".
  static readonly paymentsEnabled = paymentsEnabledFromEnv();

  private readonly logger = new Logger(ConsultationsService.name);

  /// A doctor whose app has not been heard from in this long is not online,
  /// whatever their record says. Comfortably longer than the incoming-call poll
  /// interval, so an ordinary slow request does not read as a doctor vanishing.
  static readonly presenceWindowMs = 90_000;

  /// How long a doctor who is Online but whose app has gone quiet can still be
  /// rung by push.
  ///
  /// Android kills a backgrounded app within minutes, which stops the
  /// heartbeat — and matching used to read that as the doctor having left, so
  /// a doctor whose dial said Online was never rung once their phone was in a
  /// pocket. The dial is the doctor's own statement, and **by default it is
  /// trusted until they switch it off**: Online stays Online through a killed
  /// app, a reboot or a night, because that is what the product promises the
  /// doctor. `PUSH_REACHABLE_HOURS` puts a cap on it for a deployment that
  /// wants one; unset or 0 means no cap.
  ///
  /// What keeps an unreachable doctor off the list is the device check, not
  /// the clock — see `reachableDoctorIds`. A phone that uninstalled the app
  /// has its token pruned on the first failed push, and then stops counting.
  static readonly pushReachableMs =
    Number(process.env.PUSH_REACHABLE_HOURS ?? 0) * 60 * 60_000;

  /// The oldest `lastSeenAt` an Online doctor may have and still be offered to
  /// a patient, or null when there is no cap.
  static reachableSince(now = Date.now()): Date | null {
    const ms = ConsultationsService.pushReachableMs;
    return ms > 0 ? new Date(now - ms) : null;
  }

  /// True when this doctor's app checked in within the heartbeat window.
  static isFresh(doctor: DoctorDoc, now = Date.now()): boolean {
    return (
      (doctor.availability?.lastSeenAt?.getTime() ?? 0) >=
      now - ConsultationsService.presenceWindowMs
    );
  }

  /// True when the doctor is Online and inside the cap, if there is one. Says
  /// nothing about a device — that needs a query; see `reachableDoctorIds`.
  static isOnlineNow(doctor: DoctorDoc, now = Date.now()): boolean {
    if (doctor.availability?.isOnline !== true) return false;

    const since = ConsultationsService.reachableSince(now);
    return (
      since === null ||
      (doctor.availability?.lastSeenAt?.getTime() ?? 0) >= since.getTime()
    );
  }

  /// Which of these doctors a patient can actually reach right now: Online,
  /// and either their app is open or there is a device to ring.
  ///
  /// The one rule both matching and the directory apply, so a doctor the
  /// listing offers is a doctor matching will ring. Before this they differed
  /// on the device, and a patient could pick — and pay — a doctor who was then
  /// silently skipped.
  static async reachableDoctorIds(
    doctors: DoctorDoc[],
    push: Pick<PushService, 'usersWithDevices'>,
    now = Date.now(),
  ): Promise<Set<string>> {
    const online = doctors.filter((doctor) =>
      ConsultationsService.isOnlineNow(doctor, now),
    );
    const quiet = online.filter(
      (doctor) => !ConsultationsService.isFresh(doctor, now),
    );
    const withDevices = await push.usersWithDevices(
      quiet.map((doctor) => doctor.userId),
    );

    return new Set(
      online
        .filter(
          (doctor) =>
            ConsultationsService.isFresh(doctor, now) ||
            withDevices.has(String(doctor.userId)),
        )
        .map((doctor) => String(doctor._id)),
    );
  }

  /// How long one doctor's phone rings before the request moves on. Long enough
  /// to pick a phone up off a desk — and for a phone whose app was killed to
  /// wake, draw the call and start the app on Accept — short enough that a
  /// patient is not waiting on someone who has walked away.
  static readonly ringTimeoutMs = 45_000;

  /// How long a patient waits overall before the request is given up on. The
  /// app shows a "no doctor available" state rather than spinning forever.
  static readonly searchTimeoutMs = 180_000;

  /// How early either side may open a booked consultation, and how long after
  /// its time it stays openable.
  ///
  /// A window rather than an exact instant, because two people do not arrive on
  /// the same second: a patient who is five minutes early should be let in, and
  /// a doctor running ten minutes late should still find the appointment there.
  static readonly bookingLeadMs = 15 * 60_000;
  static readonly bookingGraceMs = 60 * 60_000;

  /// How far ahead a slot may be booked. A year out is not a plan, it is a
  /// mis-parsed date, and the diary is better off refusing it.
  static readonly bookingHorizonMs = 90 * 24 * 60 * 60_000;

  constructor(
    @InjectModel(Consultation.name)
    private readonly consultations: Model<ConsultationDoc>,
    @InjectModel(Doctor.name) private readonly doctors: Model<DoctorDoc>,
    @InjectModel(Patient.name) private readonly patients: Model<PatientDoc>,

    /// Read to join an instant consultation up with the payment that bought it.
    /// The collection rather than `PaymentsService`, which would be a cycle:
    /// that service already reads consultations, to mark a booking paid.
    @InjectModel(Payment.name) private readonly payments: Model<PaymentDoc>,
    private readonly signalling: SignallingService,

    /// Rings the doctor's handset, not just their open app.
    private readonly push: PushService,
    /// Returns the money when a paid consultation ends with nobody having
    /// taken it. See `PaymentsService.refundUnfulfilled` for which endings
    /// qualify and why scheduled bookings do not.
    private readonly paymentsService: PaymentsService,

    /// Tells both sides a slot was booked, and reminds them as it comes round.
    /// A booking has nothing to ring — nobody is waiting — so this rather than
    /// [push] is what reaches either of them before the day arrives.
    private readonly notifications: NotificationsService,
  ) {}

  // --- Patient side ---------------------------------------------------------

  /// Files a request and offers it to a doctor if one is free this instant.
  ///
  /// Answers whatever state it reached — `ringing` when a doctor was found,
  /// `searching` when none was. The patient's screen polls either way, so there
  /// is no reason to make this wait for a doctor before answering.
  async requestInstant(
    user: CurrentAppUser,
    dto: RequestConsultationDto,
  ): Promise<ConsultationJson> {
    // One live request per patient. Without this, a patient who taps Consult
    // Now twice rings two doctors for one conversation, and one of them is
    // guaranteed to be stood up.
    const existing = await this.consultations
      .findOne({
        patientUserId: user.objectId,
        status: { $in: ['searching', ...LIVE_STATUSES] },
      })
      .exec();

    if (existing) {
      throw new ConflictException({
        code: 'consultation_in_progress',
        message: 'You already have a consultation in progress.',
      });
    }

    // "Consult this doctor now" aimed at the caller's own doctor profile. Only
    // a named doctor can be checked here; an open request is kept off the
    // caller's own profile by matching.
    if (dto.doctorId && Types.ObjectId.isValid(dto.doctorId)) {
      const named = await this.doctors
        .findById(dto.doctorId)
        .select('userId')
        .lean()
        .exec();
      if (named) refuseOwnDoctorProfile(user, named);
    }

    const consultation = await this.consultations.create({
      patientUserId: user.objectId,
      patientName: await this.patientNameFor(user, dto),
      isAnonymous: dto.isAnonymous === true,
      // Never on an anonymous consultation, whatever the client says.
      recordingConsent:
        dto.recordingConsent === true && dto.isAnonymous !== true,
      mode: dto.mode,
      speciality: dto.speciality ?? null,
      concern: dto.concern?.trim() || null,
      requestedDoctorId: dto.doctorId
        ? new Types.ObjectId(dto.doctorId)
        : null,
      status: 'searching',
      // Random rather than derived from the ids in it. A channel a third party
      // can compute is a channel they can join, and the signalling store does
      // not authenticate — the room's name is the only thing keeping a
      // consultation private until it does.
      channelId: `consult-${randomUUID()}`,
      requestedAt: new Date(),
    });

    this.logger.log(
      `consultation ${consultation.id} requested by user ${user.id} (${dto.mode})`,
    );

    await this.attachPaymentFor(user, consultation);

    await this.tryMatch(consultation);

    return this.toJson(consultation, 'patient');
  }

  /// Links the payment the patient just made to the consultation it bought.
  ///
  /// Instant consultations are paid for **before** they exist: the patient pays
  /// on a doctor's profile, and no row is written until this call. So the order
  /// cannot carry a consultation id the way a booking's can, and something has
  /// to join the two up afterwards or every instant consultation leaves a
  /// payment with nothing attached to it — indistinguishable, later, from money
  /// taken for a consultation that never happened.
  ///
  /// Matched on what the order already recorded: the same patient, the same
  /// doctor, the same mode, paid, and not yet attached to anything. Narrow, but
  /// a heuristic all the same — the alternative was threading a payment id
  /// through the matching pipeline, six layers of it, for a link the server can
  /// make from what it already knows.
  ///
  /// **It fails safe.** The risk is a patient who pays, abandons, and pays
  /// again within the window: the newer payment attaches and the older is left
  /// unattached — which is exactly the state worth finding, and the one a
  /// refund should be issued against. Nothing is double-attached and nothing is
  /// silently discarded.
  ///
  /// Never throws. A consultation the patient has paid for must not fail to be
  /// filed because the bookkeeping behind it could not be tidied.
  private async attachPaymentFor(
    user: CurrentAppUser,
    consultation: ConsultationDoc,
  ): Promise<void> {
    try {
      const doctorId = consultation.requestedDoctorId;
      if (!doctorId) return;

      const payment = await this.payments
        .findOneAndUpdate(
          {
            patientUserId: user.objectId,
            doctorId,
            mode: consultation.mode,
            consultationId: null,
            status: { $in: ['paid', 'captured'] },
          },
          { $set: { consultationId: consultation._id } },
          // Newest first, so a retry attaches the payment that actually got the
          // patient here rather than an older abandoned one.
          { sort: { createdAt: -1 }, new: true },
        )
        .exec();

      if (!payment) return;

      consultation.fee = payment.amountPaise / 100;
      consultation.paidAt = payment.verifiedAt ?? payment.capturedAt ?? new Date();
      consultation.paymentId = payment._id as Types.ObjectId;
      await consultation.save();

      this.logger.log(
        `consultation ${consultation.id} attached to payment ${payment.razorpayOrderId}`,
      );
    } catch (error) {
      this.logger.error(
        `could not attach a payment to consultation ${consultation.id}: ${String(error)}`,
      );
    }
  }

  /// Books a consultation with a named doctor at a named time.
  ///
  /// The counterpart to `requestInstant`, and the thing that was missing: the
  /// app's booking flow ended at a "Appointment scheduled" screen that wrote
  /// nothing anywhere, so the slot existed only as a sentence the patient had
  /// read. No record meant no row on the doctor's dashboard, nothing on either
  /// appointment list, and nothing to join when the time came.
  ///
  /// Unlike an instant request this does not ring anybody and does not touch
  /// matching. It writes a row in `scheduled`, which is a state nothing sweeps
  /// and nothing treats as busy, and both apps read it off their diaries until
  /// its time comes round.
  async schedule(
    user: CurrentAppUser,
    dto: ScheduleConsultationDto,
  ): Promise<ConsultationJson> {
    const at = new Date(dto.scheduledAt);
    const now = Date.now();

    if (Number.isNaN(at.getTime())) {
      throw new BadRequestException({
        code: 'invalid_slot',
        message: 'Pick a time for the appointment.',
      });
    }

    // A slot that has already gone is one the strip should not have offered —
    // usually a patient who left the screen open over the hour. Refused rather
    // than booked, so it does not appear on a diary as already missed.
    if (at.getTime() < now - ConsultationsService.bookingLeadMs) {
      throw new BadRequestException({
        code: 'slot_in_the_past',
        message: 'That time has already passed. Pick another slot.',
      });
    }

    if (at.getTime() > now + ConsultationsService.bookingHorizonMs) {
      throw new BadRequestException({
        code: 'slot_too_far_out',
        message: 'Appointments can be booked up to three months ahead.',
      });
    }

    if (!Types.ObjectId.isValid(dto.doctorId)) throw this.doctorGone();

    const doctor = await this.doctors.findById(dto.doctorId).exec();

    // Same answer for "no such doctor" and "not approved": a booking route that
    // distinguishes them is a booking route that tells you who has applied.
    if (!doctor || doctor.verification?.status !== 'approved') {
      throw this.doctorGone();
    }

    refuseOwnDoctorProfile(user, doctor);

    // No valid fee, no booking — even with payments paused, when nothing else
    // would stop a consultation priced at ₹0 being agreed to.
    if (this.feeFor(doctor, dto.mode) === null) {
      throw new BadRequestException({
        code: 'fee_not_set',
        message:
          'This doctor has not set a consultation fee yet. Please choose another doctor.',
      });
    }

    // The doctor's diary, not the patient's. Two patients tapping the same slot
    // seconds apart both saw it free on the strip, and the second one has to be
    // told — quietly writing the double booking is how two people end up ringing
    // one doctor at three o'clock.
    // The same rule the booking grid uses — see `DoctorsService.scheduleById`.
    // A hold that was never paid for stops counting once its window passes, or
    // the grid would offer a slot that this then refuses, and the patient who
    // abandoned the checkout would be the one person unable to rebook it.
    const holdExpiredBefore = new Date(
      Date.now() - ConsultationsService.holdMinutes * 60_000,
    );

    const clash = await this.consultations
      .findOne({
        doctorId: doctor._id,
        status: 'scheduled',
        scheduledAt: at,
        $or: [
          { paidAt: { $ne: null } },
          // Confirmed without payment, while payments are off.
          { confirmedAt: { $ne: null } },
          { requestedAt: { $gte: holdExpiredBefore } },
        ],
      })
      .exec();

    if (clash) {
      throw new ConflictException({
        code: 'slot_taken',
        message: 'That slot has just been booked. Please pick another.',
      });
    }

    const consultation = await this.consultations.create({
      patientUserId: user.objectId,
      patientName: await this.patientNameFor(user, dto),
      isAnonymous: dto.isAnonymous === true,
      // Never on an anonymous consultation, whatever the client says.
      recordingConsent:
        dto.recordingConsent === true && dto.isAnonymous !== true,
      doctorId: doctor._id,
      doctorUserId: doctor.userId,
      // Bound to the doctor the patient chose, the same way a named instant
      // request is. Nothing re-matches a booking, but the field is what says
      // whose appointment this was if one ever has to be re-offered.
      requestedDoctorId: doctor._id as Types.ObjectId,
      mode: dto.mode,
      speciality: doctor.specialty ?? null,
      concern: dto.concern?.trim() || null,
      status: 'scheduled',
      scheduledAt: at,
      // Fixed now, not when the call happens. A doctor who raises their fee next
      // week has not raised the price of an appointment already agreed to —
      // which is the same rule `accept` follows for an instant consultation.
      fee: this.feeFor(doctor, dto.mode),
      channelId: `consult-${randomUUID()}`,
      requestedAt: new Date(),
      // Payments paused: confirmed now rather than held for a payment.
      confirmedAt: ConsultationsService.paymentsEnabled ? null : new Date(),
    });

    this.logger.log(
      `consultation ${consultation.id} booked with doctor ${doctor.id} ` +
        `for ${at.toISOString()} (${dto.mode})`,
    );

    // **Payments paused**: no payment is coming to confirm this, so it is
    // announced here instead — the "booked" notification to both sides and
    // the reminders before it starts. Never fails the booking: the slot is
    // already the patient's whether or not a notification goes out.
    if (!ConsultationsService.paymentsEnabled) {
      try {
        await this.notifications.announceBooking({
          consultationId: String(consultation.id),
          startsAt: at,
          patientUserId: consultation.patientUserId,
          // An anonymous booking stays anonymous in the tray too.
          patientName: consultation.isAnonymous
            ? 'Anonymous patient'
            : consultation.patientName,
          doctorUserId: doctor.userId,
          doctorName: doctor.fullName,
        });
      } catch (error) {
        this.logger.error(
          `booking ${consultation.id} confirmed but not announced: ${String(error)}`,
        );
      }
      return this.toJson(consultation, 'patient');
    }

    // **Nothing is announced here, and that is the fix.** This row is a slot
    // *held* while the patient pays, not an appointment either side has agreed
    // to — payment has not been attempted yet and may well fail or be cancelled.
    //
    // Announcing at this point pushed "Consultation booked" to the patient and
    // "New appointment booked" to the doctor the instant the slot was held. So a
    // patient whose payment then failed watched a booking confirmation and a
    // payment error arrive together, and read it, reasonably, as the app having
    // booked their consultation without ever asking them to pay. The doctor got
    // a diary entry for a consultation nobody had paid for.
    //
    // `PaymentsService.markConsultationPaid` announces it instead, once the
    // money is confirmed — and only once, however many times it is told.
    return this.toJson(consultation, 'patient');
  }

  /// The polled read, and the place matching actually keeps happening.
  ///
  /// Retrying the match on every poll is what lets a request filed against an
  /// empty roster connect the moment a doctor comes online, with no second
  /// request and nothing scheduled server-side. The same call sweeps a ring that
  /// timed out, so a doctor who never picked up does not hold the request.
  async byId(user: CurrentAppUser, id: string): Promise<ConsultationJson> {
    const consultation = await this.own(user, id);

    await this.advance(consultation);

    return this.toJson(consultation, this.partyOf(consultation, user));
  }

  /// The patient withdrawing. Cancelling one that already connected is refused —
  /// that is an end, not a withdrawal, and the two read differently to whoever
  /// looks at why a consultation never happened.
  async cancel(user: CurrentAppUser, id: string): Promise<ConsultationJson> {
    const consultation = await this.own(user, id);

    // A booking is cancellable too, and for longer: the patient is not waiting
    // on anybody, so there is no queue place to give up — only an appointment
    // to call off. Leaving `scheduled` out here is what would strand a patient
    // with a Thursday appointment they no longer want on their upcoming list.
    if (
      consultation.status === 'scheduled' ||
      consultation.status === 'searching' ||
      consultation.status === 'ringing'
    ) {
      // Read before the status changes: whether money goes back depends on what
      // this was, and after the next line every one of them reads `cancelled`.
      const wasUnanswered =
        consultation.status === 'searching' ||
        consultation.status === 'ringing';

      // Whose phone is ringing for this right now, if anyone's.
      const ringingDoctor =
        consultation.status === 'ringing' ? consultation.doctorUserId : null;

      consultation.status = 'cancelled';
      consultation.endedAt = new Date();
      consultation.endedBy = 'patient';
      await consultation.save();

      this.logger.log(`consultation ${consultation.id} cancelled by patient`);

      // Stops the doctor's phone. Their app may be killed, with a full-screen
      // call up that nothing else will take down.
      if (ringingDoctor) {
        await this.push.sendCallEnded(
          ringingDoctor,
          String(consultation.id),
          'cancelled',
        );
      }

      // The reminders for an appointment that is not happening. The sweeper
      // would not push them anyway — it re-reads the status before it sends —
      // but they would sit on the notifications page counting down to a
      // consultation that was called off.
      await this.notifications.dropPending(consultation.id as string);

      // Withdrawn before any doctor took it, so nothing was delivered. A
      // scheduled booking is not refunded here — see `refundUnfulfilled`.
      if (wasUnanswered) {
        await this.paymentsService.refundUnfulfilled(
          consultation._id as Types.ObjectId,
          'withdrawn before a doctor answered',
        );
      }
    }

    return this.toJson(consultation, this.partyOf(consultation, user));
  }

  // --- Doctor side ----------------------------------------------------------

  /// What the doctor's app polls: "is anything ringing for me?"
  ///
  /// Doubles as the presence heartbeat. A doctor whose app is asking this is a
  /// doctor whose app is running, which is the only honest evidence of being
  /// online there is — better than a flag set once and never revisited.
  async incomingFor(user: CurrentAppUser): Promise<ConsultationJson | null> {
    const doctor = await this.doctorFor(user);
    if (!doctor) return null;

    await this.touchPresence(doctor);

    const consultation = await this.consultations
      .findOne({
        doctorUserId: user.objectId,
        status: { $in: LIVE_STATUSES },
      })
      .sort({ ringingAt: 1 })
      .exec();

    if (!consultation) return null;

    // A ring the doctor never answered is swept here too, so their own poll
    // stops showing a call that has already moved on to someone else.
    await this.advance(consultation);

    if (!consultation.doctorUserId?.equals(user.objectId)) return null;

    return this.toJson(consultation, 'doctor');
  }

  async accept(user: CurrentAppUser, id: string): Promise<ConsultationJson> {
    const consultation = await this.forDoctor(user, id);

    if (
      consultation.status === 'accepted' ||
      consultation.status === 'in_progress'
    ) {
      // Idempotent: a doctor who taps Accept twice, or whose first answer was
      // lost on a flaky connection, gets the call rather than an error.
      return this.toJson(consultation, 'doctor');
    }

    if (consultation.status !== 'ringing') {
      throw new ConflictException({
        code: 'consultation_gone',
        message: 'That consultation is no longer waiting.',
      });
    }

    const doctor = await this.doctorFor(user);
    if (!doctor) throw this.notFound();

    consultation.status = 'accepted';
    consultation.acceptedAt = new Date();
    consultation.fee = this.feeFor(doctor, consultation.mode);
    await consultation.save();

    this.logger.log(
      `consultation ${consultation.id} accepted by doctor ${doctor.id}`,
    );

    return this.toJson(consultation, 'doctor');
  }

  /// The doctor turning it down. The request goes back to the queue rather than
  /// dying — the patient asked for *a* doctor, not this one.
  async decline(user: CurrentAppUser, id: string): Promise<ConsultationJson> {
    const consultation = await this.forDoctor(user, id);

    if (consultation.status === 'ringing') {
      await this.releaseToQueue(consultation, 'declined', 'declined');
    }

    return this.toJson(consultation, 'doctor');
  }

  // --- Either side ----------------------------------------------------------

  /// Called when a screen actually opens the room. Idempotent, and called by
  /// both parties — the first one through moves the consultation to
  /// `in_progress`, which is what the doctor's dashboard reads as a live call.
  async join(user: CurrentAppUser, id: string): Promise<ConsultationJson> {
    const consultation = await this.own(user, id);

    // A booking has no accept step — both sides agreed when it was made — so
    // the first one to open it at the appointed time starts the call. Refused
    // outside the window, because an appointment anyone could open on the day
    // it was booked is not an appointment.
    if (consultation.status === 'scheduled') {
      const due = consultation.scheduledAt?.getTime() ?? 0;
      const now = Date.now();

      if (now < due - ConsultationsService.bookingLeadMs) {
        throw new ConflictException({
          code: 'consultation_not_due',
          message: 'This appointment has not started yet.',
        });
      }

      if (now > due + ConsultationsService.bookingGraceMs) {
        throw new ConflictException({
          code: 'consultation_missed',
          message: 'This appointment has passed.',
        });
      }

      consultation.status = 'in_progress';
      consultation.acceptedAt ??= new Date();
      consultation.startedAt = new Date();
      await consultation.save();

      return this.toJson(consultation, this.partyOf(consultation, user));
    }

    if (consultation.status === 'accepted') {
      consultation.status = 'in_progress';
      consultation.startedAt = new Date();
      await consultation.save();
    }

    return this.toJson(consultation, this.partyOf(consultation, user));
  }

  /// The call is connected — a phone's media is flowing. Starts the call's
  /// clock: the duration both phones show, and the one recorded, counts from
  /// this moment rather than from when the call screen opened (which included
  /// the ringing).
  ///
  /// The first report wins and later ones change nothing — both phones send
  /// it, a reconnect sends it again, and the clock must not jump back to zero.
  /// Matched on `connectedAt: null` in one write, so two arriving together
  /// cannot both set it.
  async markConnected(
    user: CurrentAppUser,
    id: string,
  ): Promise<ConsultationJson> {
    const consultation = await this.own(user, id);

    if (
      !consultation.connectedAt &&
      (consultation.status === 'in_progress' ||
        consultation.status === 'accepted')
    ) {
      const updated = await this.consultations
        .findOneAndUpdate(
          { _id: consultation._id, connectedAt: null },
          { $set: { connectedAt: new Date() } },
          { new: true },
        )
        .exec();
      if (updated) {
        return this.toJson(updated, this.partyOf(updated, user));
      }
      const fresh = await this.own(user, id);
      return this.toJson(fresh, this.partyOf(fresh, user));
    }

    return this.toJson(consultation, this.partyOf(consultation, user));
  }

  /// Hanging up. Either party may, and the record remembers which — a doctor
  /// dropping a call and a patient ending one are not the same event.
  async end(user: CurrentAppUser, id: string): Promise<ConsultationJson> {
    const consultation = await this.own(user, id);
    const party = this.partyOf(consultation, user);

    if (!['completed', 'cancelled', 'expired'].includes(consultation.status)) {
      consultation.status = 'completed';
      consultation.endedAt = new Date();
      consultation.endedBy = party;
      await consultation.save();

      // The handshake is worthless once the call is over, and a channel left
      // behind would let a stale screen re-offer into a finished consultation.
      this.signalling.clear(consultation.channelId);

      this.logger.log(
        `consultation ${consultation.id} ended by ${party} ` +
          `after ${durationOf(consultation)}s`,
      );
    }

    return this.toJson(consultation, party);
  }

  /// The patient's rating, which is also where a doctor's running average comes
  /// from. Written straight onto the doctor rather than aggregated per read —
  /// see `DoctorRating`.
  async rate(
    user: CurrentAppUser,
    id: string,
    dto: RateConsultationDto,
  ): Promise<ConsultationJson> {
    const consultation = await this.own(user, id);

    if (!consultation.patientUserId.equals(user.objectId)) {
      throw new BadRequestException({
        code: 'rating_not_yours',
        message: 'Only the patient can rate a consultation.',
      });
    }

    if (consultation.status !== 'completed') {
      throw new BadRequestException({
        code: 'consultation_not_finished',
        message: 'Rate the consultation once it has finished.',
      });
    }

    if (consultation.rating !== null) {
      throw new ConflictException({
        code: 'already_rated',
        message: 'You have already rated this consultation.',
      });
    }

    consultation.rating = dto.rating;
    consultation.feedback = dto.feedback?.trim() || null;
    consultation.callQuality = dto.callQuality ?? null;
    consultation.feedbackTags = (dto.tags ?? [])
      .map((tag) => tag.trim())
      .filter(Boolean);
    await consultation.save();

    if (consultation.doctorId) {
      // Incremental mean. One read and one write, and it stays correct as long
      // as a rating is only ever written once — which the guard above is what
      // guarantees.
      const doctor = await this.doctors.findById(consultation.doctorId).exec();

      if (doctor) {
        const count = (doctor.rating?.count ?? 0) + 1;
        const total = (doctor.rating?.average ?? 0) * (count - 1) + dto.rating;

        doctor.rating = {
          count,
          average: Math.round((total / count) * 10) / 10,
        };
        await doctor.save();
      }
    }

    return this.toJson(consultation, 'patient');
  }

  // --- Signalling -----------------------------------------------------------

  /// Records one step of the handshake, from whichever party is calling.
  ///
  /// Scoped to the consultation and to the two people in it. The channel is
  /// addressed by consultation id rather than by the channel name, so a caller
  /// cannot post into a room they are not part of even if they learn its name.
  async postSignal(
    user: CurrentAppUser,
    id: string,
    dto: PostSignalDto,
  ): Promise<void> {
    const consultation = await this.own(user, id);
    const party = this.partyOf(consultation, user);

    if (consultation.status !== 'accepted' && consultation.status !== 'in_progress') {
      // Nothing to negotiate before both sides hold the channel, and nothing
      // after it closes. Refusing here stops a stale screen from reviving a
      // finished call's channel.
      throw new ConflictException({
        code: 'consultation_not_live',
        message: 'That consultation is not connected.',
      });
    }

    if (dto.kind === 'candidate') {
      if (dto.candidate) {
        this.signalling.addCandidate(
          consultation.channelId,
          party,
          dto.candidate,
        );
      }
      return;
    }

    if (dto.sdp) {
      this.signalling.setDescription(consultation.channelId, party, {
        type: dto.type ?? dto.kind,
        sdp: dto.sdp,
      });
    }
  }

  /// What the peer has posted that this caller has not seen.
  ///
  /// Answers with the consultation too, so the one poll that drives the call
  /// screen also tells it when the other side hung up — otherwise a phone whose
  /// peer connection has not noticed the drop sits on a dead call.
  async readSignal(
    user: CurrentAppUser,
    id: string,
    afterCandidate: number,
  ): Promise<{
    consultation: ConsultationJson;
    signal: SignalInbox;
  }> {
    const consultation = await this.own(user, id);
    const party = this.partyOf(consultation, user);

    return {
      consultation: await this.toJson(consultation, party),
      signal: this.signalling.inboxFor(
        consultation.channelId,
        party,
        afterCandidate,
      ),
    };
  }

  /// The STUN and TURN servers a call should be configured with.
  iceServers(user: CurrentAppUser): IceServer[] {
    return this.signalling.iceServers(user.id);
  }

  /// A patient's own consultations, newest first.
  async historyFor(
    user: CurrentAppUser,
    limit = 20,
  ): Promise<ConsultationJson[]> {
    const rows = await this.consultations
      .find({ patientUserId: user.objectId })
      .sort({ requestedAt: -1 })
      .limit(Math.min(limit, 100))
      .exec();

    return Promise.all(rows.map((row) => this.toJson(row, 'patient')));
  }

  // --- Matching -------------------------------------------------------------

  /// Moves a consultation on if time has passed: rings out, or gives up.
  ///
  /// Driven by reads rather than by a scheduler. Both apps poll while anything
  /// is live, so the state is looked at often enough for the timeouts to hold to
  /// within a poll — and a cron that has to be deployed, supervised and reasoned
  /// about separately buys nothing over that.
  private async advance(consultation: ConsultationDoc): Promise<void> {
    const now = Date.now();

    // A booking nobody turned up for. Swept for the same reason a ring is:
    // otherwise last Tuesday's appointment sits at the top of the doctor's
    // upcoming list forever, and the list stops meaning anything.
    if (consultation.status === 'scheduled') {
      const due = consultation.scheduledAt?.getTime() ?? 0;

      if (now > due + ConsultationsService.bookingGraceMs) {
        consultation.status = 'expired';
        consultation.endedAt = new Date();
        consultation.endedBy = 'system';
        await consultation.save();

        this.logger.log(`consultation ${consultation.id} missed its slot`);
      }

      return;
    }

    if (consultation.status === 'ringing') {
      const ringingFor = now - (consultation.ringingAt?.getTime() ?? now);

      if (ringingFor > ConsultationsService.ringTimeoutMs) {
        await this.releaseToQueue(consultation, 'rang out', 'timeout');
      }
    }

    if (consultation.status === 'searching') {
      const waitingFor = now - consultation.requestedAt.getTime();

      if (waitingFor > ConsultationsService.searchTimeoutMs) {
        consultation.status = 'expired';
        consultation.endedAt = new Date();
        consultation.endedBy = 'system';
        await consultation.save();

        this.logger.log(`consultation ${consultation.id} expired unmatched`);

        // No doctor answered. The patient paid for a consultation the platform
        // could not provide, which is the plainest refund case there is.
        await this.paymentsService.refundUnfulfilled(
          consultation._id as Types.ObjectId,
          'no doctor answered',
        );
        return;
      }

      await this.tryMatch(consultation);
    }
  }

  /// Hands the request back to the queue, remembering who passed on it.
  private async releaseToQueue(
    consultation: ConsultationDoc,
    why: string,
    reason: CallEndReason,
  ): Promise<void> {
    const doctorId = consultation.doctorId;
    const doctorUserId = consultation.doctorUserId;

    if (doctorId) consultation.declinedBy.push(doctorId);

    consultation.doctorId = null;
    consultation.doctorUserId = null;
    consultation.ringingAt = null;
    consultation.status = 'searching';
    await consultation.save();

    this.logger.log(`consultation ${consultation.id} ${why}, back to searching`);

    // The phone that was ringing stops. On a timeout it would stop on its own
    // eventually, but the handset's clock started when the push landed, not
    // when the server rang — and on a decline the doctor may have other
    // devices still ringing for a call they have already turned down.
    if (doctorUserId) {
      await this.push.sendCallEnded(
        doctorUserId,
        String(consultation.id),
        reason,
      );
    }

    // Straight back out to the next doctor rather than waiting for the next
    // poll. The patient has already sat through one ring.
    await this.tryMatch(consultation);
  }

  /// Offers a searching consultation to the best available doctor.
  ///
  /// Leaves it searching when nobody is free, which is not a failure — the next
  /// poll tries again, and a doctor coming online is what resolves it.
  private async tryMatch(consultation: ConsultationDoc): Promise<void> {
    if (consultation.status !== 'searching') return;

    const now = Date.now();
    const reachableSince = ConsultationsService.reachableSince(now);

    // Doctors occupied by another consultation right now. Read against the same
    // `LIVE_STATUSES` the dashboard uses, so "busy" means one thing.
    const busy = await this.consultations
      .distinct('doctorId', { status: { $in: LIVE_STATUSES } })
      .exec();

    const candidates = await this.doctors
      .find({
        'verification.status': 'approved',
        'availability.isOnline': true,
        // The wide window, not the heartbeat's — and no window at all unless
        // one is configured. Narrowed below to the doctors who can actually
        // be reached — see `pushReachableMs`.
        ...(reachableSince
          ? { 'availability.lastSeenAt': { $gte: reachableSince } }
          : {}),
        // A doctor who turned incoming consultations off in their settings is
        // not rung. `$ne: false` rather than `true`, so every record written
        // before the field existed still matches — a missing preference is not
        // a doctor who opted out.
        'notifications.newConsultations': { $ne: false },
        // Never the patient's own doctor profile. One account can be both, and
        // ringing someone with their own request would have them consult
        // themselves.
        userId: { $ne: consultation.patientUserId },
        _id: {
          $nin: [...busy.filter(Boolean), ...consultation.declinedBy],
          // A request for a named doctor is offered to them and to nobody
          // else. Combined with `$nin` above, so a doctor who declined their
          // own patient's request is not immediately rung again with it.
          ...(consultation.requestedDoctorId
            ? { $eq: consultation.requestedDoctorId }
            : {}),
        },
        ...(consultation.speciality
          ? { specialty: consultation.speciality }
          : {}),
        // Only doctors with a price for this kind of call: one who has not
        // set a fee (or holds a stored 0) is not offered work.
        ...hasFeeFilter(consultation.mode),
      })
      .exec();

    if (candidates.length === 0) return;

    // Two tiers. A doctor whose app is open right now answers from the banner
    // in a second or two, so they are tried first. Only when none is free does
    // the request go to a doctor whose app has gone quiet — and then only to
    // one with a device to push to, because ringing a doctor who cannot hear
    // it just makes the patient sit through a timeout.
    const isFresh = (doctor: DoctorDoc) =>
      ConsultationsService.isFresh(doctor, now);

    const fresh = candidates.filter(isFresh);
    let pool = fresh;

    if (pool.length === 0) {
      const reachable = await ConsultationsService.reachableDoctorIds(
        candidates,
        this.push,
        now,
      );
      pool = candidates.filter((doctor) => reachable.has(String(doctor._id)));
    }

    if (pool.length === 0) return;

    const chosen = await this.leastBusy(pool);

    consultation.doctorId = chosen._id as Types.ObjectId;
    consultation.doctorUserId = chosen.userId;
    consultation.status = 'ringing';
    consultation.ringingAt = new Date();
    await consultation.save();

    this.logger.log(
      `consultation ${consultation.id} ringing doctor ${chosen.id} ` +
        `(${pool.length} available, ` +
        `${isFresh(chosen) ? 'app open' : 'push only'})`,
    );

    // Ring the handset too, not just the app. Polling only reaches a doctor
    // whose app is open; this is what reaches one whose phone is in a pocket
    // with the app killed. It can never fail the match — the consultation is
    // already ringing in-app, and `sendCall` swallows its own failures.
    await this.push.sendCall(chosen.userId, {
      consultationId: String(consultation.id),
      channelId: consultation.channelId,
      mode: consultation.mode,
      callerName: consultation.isAnonymous
        ? 'Anonymous patient'
        : consultation.patientName,
      // The doctor decides whether to answer, and "why" is most of that
      // decision — which is why it is on the ringing screen as well.
      concern: consultation.concern,
      ringSeconds: Math.round(ConsultationsService.ringTimeoutMs / 1000),
    });
  }

  /// Spreads work rather than always ringing the same phone.
  ///
  /// Fewest consultations today wins; the earliest `lastSeenAt` breaks a tie, so
  /// among equally idle doctors the one waiting longest goes first. One
  /// aggregation over today's rows, not a read per doctor.
  private async leastBusy(candidates: DoctorDoc[]): Promise<DoctorDoc> {
    const since = startOfToday();
    const ids = candidates.map((doctor) => doctor._id as Types.ObjectId);

    const loads = await this.consultations.aggregate<{
      _id: Types.ObjectId;
      count: number;
    }>([
      { $match: { doctorId: { $in: ids }, requestedAt: { $gte: since } } },
      { $group: { _id: '$doctorId', count: { $sum: 1 } } },
    ]);

    const loadOf = new Map(loads.map((row) => [String(row._id), row.count]));

    return [...candidates].sort((a, b) => {
      const byLoad =
        (loadOf.get(String(a._id)) ?? 0) - (loadOf.get(String(b._id)) ?? 0);
      if (byLoad !== 0) return byLoad;

      return (
        (a.availability?.lastSeenAt?.getTime() ?? 0) -
        (b.availability?.lastSeenAt?.getTime() ?? 0)
      );
    })[0];
  }

  // --- Plumbing -------------------------------------------------------------

  /// The consultation, if this caller is one of the two people in it.
  ///
  /// Ownership is checked on every read, not only on the writes. An endpoint
  /// that takes an id and does not is one guessed id away from handing out a
  /// stranger's channel — and the channel is the call.
  private async own(user: CurrentAppUser, id: string): Promise<ConsultationDoc> {
    if (!Types.ObjectId.isValid(id)) throw this.notFound();

    const consultation = await this.consultations.findById(id).exec();

    if (
      !consultation ||
      (!consultation.patientUserId.equals(user.objectId) &&
        !consultation.doctorUserId?.equals(user.objectId))
    ) {
      throw this.notFound();
    }

    return consultation;
  }

  private async forDoctor(
    user: CurrentAppUser,
    id: string,
  ): Promise<ConsultationDoc> {
    const consultation = await this.own(user, id);

    if (!consultation.doctorUserId?.equals(user.objectId)) {
      throw this.notFound();
    }

    return consultation;
  }

  private partyOf(
    consultation: ConsultationDoc,
    user: CurrentAppUser,
  ): 'patient' | 'doctor' {
    return consultation.patientUserId.equals(user.objectId)
      ? 'patient'
      : 'doctor';
  }

  private async doctorFor(user: CurrentAppUser): Promise<DoctorDoc | null> {
    return this.doctors.findOne({ userId: user.objectId }).exec();
  }

  /// The heartbeat. Written with `updateOne` rather than through the document,
  /// so a poll landing mid-edit elsewhere cannot save a stale copy of the whole
  /// record over it.
  private async touchPresence(doctor: DoctorDoc): Promise<void> {
    await this.doctors
      .updateOne(
        { _id: doctor._id },
        { $set: { 'availability.lastSeenAt': new Date() } },
      )
      .exec();
  }

  private feeFor(doctor: DoctorDoc, mode: ConsultationMode): number | null {
    return feeForMode(doctor.fees, mode);
  }

  /// The patient's name as the doctor will see it.
  ///
  /// Takes the two fields it actually reads rather than a whole DTO, so the
  /// instant request and the booking — different shapes, same question — share
  /// one answer instead of one of them growing its own copy of the alias rule.
  private async patientNameFor(
    user: CurrentAppUser,
    dto: { isAnonymous?: boolean; alias?: string },
  ): Promise<string> {
    if (dto.isAnonymous === true) {
      return dto.alias?.trim() || 'Anonymous patient';
    }

    const patient = await this.patients
      .findOne({ userId: user.objectId })
      .exec();

    // A patient who has not filled in their profile can still consult. The
    // doctor sees their number, which is something, rather than an empty card
    // that reads like a bug.
    // `full_name`, not `fullName` — the patients collection is a port of the
    // Express service's model and keeps its snake_case field.
    return patient?.full_name?.trim() || user.phone;
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'consultation_missing',
      message: 'That consultation no longer exists.',
    });
  }

  private doctorGone(): NotFoundException {
    return new NotFoundException({
      code: 'doctor_missing',
      message: 'That doctor is no longer available.',
    });
  }

  /// The wire shape, from the point of view of whoever asked.
  ///
  /// `peerId` and `isCaller` are the two fields that make the call work, and
  /// they are why this is not a plain document dump: each side has to be told
  /// who *it* is, and exactly one side has to be told to dial.
  private async toJson(
    consultation: ConsultationDoc,
    party: 'patient' | 'doctor',
  ): Promise<ConsultationJson> {
    const doctor = consultation.doctorId
      ? await this.doctors.findById(consultation.doctorId).exec()
      : null;

    return {
      id: consultation.id as string,
      status: consultation.status,
      mode: consultation.mode,
      channelId: consultation.channelId,
      // Derived from the consultation, not from a user id: the same two people
      // consulting twice are two different pairs of peers, and a signalling
      // store keyed on a reused identity would serve one call's candidates into
      // the other.
      peerId: `${party}-${consultation.id as string}`,
      // The patient dials. Arbitrary but fixed — what matters is that the two
      // sides never both offer, and never both wait.
      isCaller: party === 'patient',
      patientName: consultation.patientName,
      isAnonymous: consultation.isAnonymous,
      recordingConsent: consultation.recordingConsent === true,
      kind: consultation.scheduledAt ? 'scheduled' : 'instant',
      scheduledAt: consultation.scheduledAt?.toISOString() ?? null,
      concern: consultation.concern ?? null,
      doctor: doctor ? toDoctorJson(doctor) : null,
      fee: consultation.fee,
      requestedAt: consultation.requestedAt.toISOString(),
      acceptedAt: consultation.acceptedAt?.toISOString() ?? null,
      startedAt: consultation.startedAt?.toISOString() ?? null,
      connectedAt: consultation.connectedAt?.toISOString() ?? null,
      endedAt: consultation.endedAt?.toISOString() ?? null,
      durationSeconds: durationOf(consultation),
      serverTime: new Date().toISOString(),
      rating: consultation.rating,
    };
  }
}

/// How long the call ran, or has been running.
///
/// Measured between the two timestamps the server wrote, so it is the same
/// number for both parties and does not depend on either phone's clock.
function durationOf(consultation: ConsultationDoc): number {
  // From the moment the call connected — not from when the call screen was
  // opened, which counted the ringing too. `startedAt` stands in only for a
  // call no phone reported connecting (an app from before the change).
  const startedAt = (
    consultation.connectedAt ?? consultation.startedAt
  )?.getTime();
  if (!startedAt) return 0;

  const until = consultation.endedAt?.getTime() ?? Date.now();

  return Math.max(0, Math.floor((until - startedAt) / 1000));
}

/// Midnight this morning, in the server's own timezone.
///
/// "Today" is the doctor's day, and the platform is one country wide. This
/// becomes wrong the moment it is not, and the fix then is a timezone on the
/// doctor's record rather than a different expression here.
export function startOfToday(): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/// [reachable] is the answer from `ConsultationsService.reachableDoctorIds` for
/// a caller that has one. Without it the flag falls back to the Online dial
/// alone, which is right for every doctor with the app installed.
export function toDoctorJson(
  doctor: DoctorDoc,
  reachable?: Set<string>,
): ConsultationDoctorJson {
  // Valid fees only. An audio-only doctor shows their audio price as the
  // headline rather than ₹0.
  const audio = feeForMode({ audio: doctor.fees?.audio }, 'audio');
  const video = feeForMode(doctor.fees, 'video') ?? audio ?? 0;

  return {
    id: doctor.id as string,
    about: doctor.bio?.trim() || null,
    languages: doctor.languages ?? [],
    qualifications: qualificationsOf(doctor),
    photoUrl: doctorPhotoUrl(doctor),
    reviewCount: doctor.rating?.count ?? 0,
    // The app renders this straight onto a card, and a doctor with no title
    // reads as a stranger. Added here rather than stored, so the doctor's own
    // profile screen still shows the name they typed.
    name: withTitle(doctor.fullName),
    speciality: doctor.specialty ?? 'General Physician',
    yearsOfExperience: doctor.yearsOfExperience ?? 0,
    rating: doctor.rating?.average ?? 0,
    consultationFee: video,
    audioConsultationFee: audio === video ? null : audio,
    isVerified: doctor.verification?.status === 'approved',
    // The same rule matching uses, so a doctor a patient can pick is a doctor
    // who will be rung.
    isAvailableNow: reachable
      ? reachable.has(String(doctor._id))
      : ConsultationsService.isOnlineNow(doctor),
  };
}

/// What a patient may be told this doctor holds.
///
/// The degree off the registration — which a reviewer read off a certificate —
/// followed by every certificate the doctor has added and a reviewer has
/// **accepted**, oldest first. A pending one is a claim nobody has checked, and
/// the whole point of the queue is that such a claim never reaches a patient.
export function qualificationsOf(doctor: DoctorDoc): string[] {
  const accepted = (doctor.documents ?? [])
    .filter(
      (document) =>
        document.type === 'certificate' &&
        document.review?.decision === 'accepted' &&
        Boolean(document.title?.trim()),
    )
    .sort((a, b) => a.uploadedAt.getTime() - b.uploadedAt.getTime())
    .map((document) => (document.title as string).trim());

  const degree = doctor.medicalDegree?.trim();

  // De-duplicated: a doctor who names a certificate after their degree should
  // not have it listed twice.
  return [...new Set([...(degree ? [degree] : []), ...accepted])];
}

/// Where an app fetches this doctor's photo, or null when there is none. The
/// `?v=` changes with the photo so a cached copy is dropped; the route ignores
/// it. Exported for the recordings list, which shows the doctor the same way.
export function doctorPhotoUrl(doctor: DoctorDoc): string | null {
  return doctor.photoStorageKey
    ? `/doctors/${String(doctor._id)}/photo?v=` +
        createHash('sha1').update(doctor.photoStorageKey).digest('hex').slice(0, 10)
    : null;
}

/// Exported so every list that names a doctor titles them the same way.
export function withTitle(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return 'Doctor';

  return /^dr\.?\s/i.test(trimmed) ? trimmed : `Dr. ${trimmed}`;
}
