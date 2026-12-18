import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';

import type { CurrentAppUser } from '@/common/auth/app-jwt.guard';
import type { AppConfiguration } from '@/common/configuration';
import {
  Consultation,
  type ConsultationDoc,
  type ConsultationMode,
} from '@/database/schemas/consultation.schema';
import { Doctor, type DoctorDoc } from '@/database/schemas/doctor.schema';
import { NotificationsService } from '@/notifications/notifications.service';
import { Payment, type PaymentDoc } from '@/database/schemas/payment.schema';
import { refuseOwnDoctorProfile } from '@/consultations/own-doctor-profile';

import type { CreateOrderDto } from './dto/create-order.dto';
import type { VerifyPaymentDto } from './dto/verify-payment.dto';
import { RazorpayClient } from './razorpay.client';
import { feeForMode } from '../common/consultation-fee';

/// What the app is told about a fee, before and after an order exists.
export interface QuoteJson {
  consultationFee: number;
  platformFee: number;
  total: number;
  currency: string;
}

export interface OrderJson extends QuoteJson {
  orderId: string;
  amountPaise: number;
  /// The **public** key id, served rather than compiled in so that rotating a
  /// key, or moving from test to live, does not need an app release. The app
  /// still ships a fallback for the case where it cannot reach this route.
  keyId: string;
  isTestMode: boolean;
}

/// Money, for consultations.
///
/// The shape of the flow, and why each step is where it is:
///
/// 1. `POST /payments/order`   — the server prices the consultation and creates
///                               a Razorpay order. **The app never sends an
///                               amount.**
/// 2. the app opens checkout with that `order_id`, which is what fixes the sum
///                               Razorpay will accept.
/// 3. `POST /payments/verify`  — the server recomputes the checkout HMAC. Until
///                               this passes, a successful payment is only a
///                               claim made by a handset.
/// 4. `POST /payments/webhook` — Razorpay tells the server directly. The safety
///                               net for every case where step 3 never happens:
///                               the app was killed mid-payment, the network
///                               dropped after the patient paid inside GPay, the
///                               handset went flat on the success screen. Money
///                               taken with no consultation filed is the single
///                               worst outcome this flow has, and step 4 is the
///                               only thing that closes it.
///
/// Steps 3 and 4 can both confirm the same payment, and routinely do. Every
/// write here is therefore idempotent — keyed on the payment id, with the
/// webhook event ids that have already been applied recorded on the row.
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    @InjectModel(Payment.name) private readonly payments: Model<PaymentDoc>,
    @InjectModel(Consultation.name)
    private readonly consultations: Model<ConsultationDoc>,
    @InjectModel(Doctor.name) private readonly doctors: Model<DoctorDoc>,
    private readonly razorpay: RazorpayClient,
    private readonly config: ConfigService<AppConfiguration, true>,

    /// Tells both sides a booking is real. Deliberately driven from here rather
    /// than from `schedule()`: an appointment nobody has paid for is not an
    /// appointment, and announcing one is how a patient ends up with a booking
    /// confirmation and a payment error in the same breath.
    private readonly notifications: NotificationsService,
  ) {}

  private get platformFee(): number {
    return this.config.get('razorpay.platformFee', { infer: true });
  }

  /// What a consultation with this doctor costs, priced server-side.
  ///
  /// Served so the payment screen shows the same figures the order will carry.
  /// The app used to compute this itself from a doctor listing plus a hard-coded
  /// fifty-rupee platform fee, which meant the number on the screen and the
  /// number charged had no mechanism keeping them equal.
  async quote(doctorId: string, mode: ConsultationMode): Promise<QuoteJson> {
    const doctor = await this.findDoctor(doctorId);
    return this.priceFor(doctor, mode);
  }

  /// Creates the Razorpay order the app's checkout opens against.
  async createOrder(
    user: CurrentAppUser,
    dto: CreateOrderDto,
  ): Promise<OrderJson> {
    this.assertConfigured();

    const doctor = await this.findDoctor(dto.doctorId);

    // Before the order exists, so someone who is also a doctor is not charged
    // for a consultation with themselves and then turned away by booking.
    refuseOwnDoctorProfile(user, doctor);

    const price = this.priceFor(doctor, dto.mode);
    const amountPaise = price.total * 100;

    // Razorpay's own floor. Worth catching here, because its refusal names a
    // minimum in paise and reads like a bug in this service rather than like a
    // doctor who has set their fee to zero.
    if (amountPaise < 100) {
      throw new BadRequestException({
        code: 'amount_too_small',
        message: 'This consultation cannot be paid for online. Please contact support.',
      });
    }

    const consultation = dto.consultationId
      ? await this.findOwnConsultation(user, dto.consultationId)
      : null;

    const order = await this.razorpay.createOrder({
      amountPaise,
      // Razorpay caps the receipt at 40 characters. A Mongo id is 24, so the
      // user's id alone fits with room for a prefix; the full pairing lives in
      // `notes`, which has no such limit.
      receipt: `cons_${user.id}`.slice(0, 40),
      notes: {
        patientUserId: user.id,
        doctorId: doctor.id as string,
        mode: dto.mode,
        ...(consultation ? { consultationId: consultation.id as string } : {}),
      },
    });

    // Written before the patient sees a payment sheet, not after they pay. A
    // webhook that arrives for an order with no row here is an amount with
    // nobody attached to it — and Razorpay will happily deliver one seconds
    // after checkout opens.
    await this.payments.create({
      razorpayOrderId: order.id,
      patientUserId: user.objectId,
      doctorId: doctor._id as Types.ObjectId,
      consultationId: consultation?._id ?? null,
      mode: dto.mode,
      consultationFee: price.consultationFee,
      platformFee: price.platformFee,
      amountPaise,
      currency: price.currency,
      status: 'created',
    });

    return {
      ...price,
      orderId: order.id,
      amountPaise,
      keyId: this.razorpay.keyId as string,
      isTestMode: this.razorpay.isTestMode,
    };
  }

  /// Confirms a payment the app has just completed.
  ///
  /// Returns the payment id to quote on the receipt, and is safe to call twice:
  /// a webhook may well have confirmed the same payment first.
  async verify(
    user: CurrentAppUser,
    dto: VerifyPaymentDto,
  ): Promise<{ paymentId: string; status: string; amount: number }> {
    const payment = await this.payments
      .findOne({ razorpayOrderId: dto.razorpayOrderId })
      .exec();

    if (!payment) {
      throw new NotFoundException({
        code: 'order_unknown',
        message: 'That payment could not be found.',
      });
    }

    // Scoped to the caller. Without this, anyone holding a valid session could
    // confirm somebody else's order and attach it to their own consultation.
    if (!payment.patientUserId.equals(user.objectId)) {
      throw new ForbiddenException({
        code: 'not_your_payment',
        message: 'That payment could not be found.',
      });
    }

    const signatureOk = this.razorpay.verifyCheckoutSignature({
      orderId: dto.razorpayOrderId,
      paymentId: dto.razorpayPaymentId,
      signature: dto.razorpaySignature,
    });

    if (!signatureOk) {
      // Loud, because there is no innocent explanation. A genuine checkout
      // always hands back a signature that matches; one that does not is either
      // a patched build or a key that has been rotated out from under a
      // running app, and both need a human to look.
      this.logger.error(
        `Checkout signature did not verify for order ${dto.razorpayOrderId} ` +
          `(patient ${user.id}). Payment NOT confirmed.`,
      );

      payment.status = 'failed';
      payment.failureReason = 'checkout signature mismatch';
      await payment.save();

      throw new BadRequestException({
        code: 'signature_mismatch',
        message:
          'We could not confirm that payment. If money has left your account it will be returned automatically.',
      });
    }

    // Attach the consultation if the app has one now that it did not at order
    // time — the instant flow files its row only once a doctor answers.
    if (dto.consultationId && !payment.consultationId) {
      const consultation = await this.findOwnConsultation(
        user,
        dto.consultationId,
      );
      payment.consultationId = consultation._id as Types.ObjectId;
    }

    payment.razorpayPaymentId = dto.razorpayPaymentId;
    payment.signatureVerified = true;
    payment.verifiedAt ??= new Date();
    // Not `captured` — that word is reserved for what a webhook confirms
    // server-to-server. This is as far as evidence from the handset can take it,
    // and it is far enough to let the consultation go ahead.
    if (payment.status === 'created' || payment.status === 'failed') {
      payment.status = 'paid';
    }
    await payment.save();

    await this.markConsultationPaid(payment);

    // How it was paid — UPI, card, net banking — for the patient's receipt.
    // Normally the `payment.captured` webhook reports it; asked for here too
    // so the receipt does not depend on the webhook having been set up, or
    // having arrived yet. Best effort: the payment is already confirmed.
    if (!payment.method) {
      try {
        const remote = await this.razorpay.fetchPayment(dto.razorpayPaymentId);
        if (remote.method) {
          await this.payments
            .updateOne({ _id: payment._id }, { $set: { method: remote.method } })
            .exec();
        }
      } catch (error) {
        this.logger.warn(
          `could not read the method for payment ${dto.razorpayPaymentId}: ${String(error)}`,
        );
      }
    }

    return {
      paymentId: payment.razorpayPaymentId,
      status: payment.status,
      amount: payment.amountPaise / 100,
    };
  }

  /// Applies a webhook delivery. Called only after the signature has verified.
  ///
  /// Never throws for an event it does not recognise: a non-2xx makes Razorpay
  /// retry, and retrying something that will never be understood just fills the
  /// log until the endpoint is disabled for failing too often.
  async applyWebhook(event: {
    id: string;
    name: string;
    payload: unknown;
  }): Promise<void> {
    const entity = readPaymentEntity(event.payload);
    if (!entity?.order_id) {
      this.logger.warn(`Webhook ${event.name} carried no order id; ignored.`);
      return;
    }

    const payment = await this.payments
      .findOne({ razorpayOrderId: entity.order_id })
      .exec();

    if (!payment) {
      // Orders created outside this service — a payment link sent by hand from
      // the dashboard, most likely. Worth a line in the log and nothing more.
      this.logger.warn(
        `Webhook ${event.name} for unknown order ${entity.order_id}; ignored.`,
      );
      return;
    }

    // Razorpay retries until it gets a 2xx, so the same event arriving two or
    // three times is the normal case rather than the exotic one.
    if (event.id && payment.handledEventIds.includes(event.id)) {
      this.logger.log(`Webhook ${event.id} already applied; nothing to do.`);
      return;
    }

    switch (event.name) {
      case 'payment.captured':
      case 'order.paid':
        payment.razorpayPaymentId ??= entity.id ?? null;
        payment.method ??= entity.method ?? null;
        payment.status = 'captured';
        payment.capturedAt ??= new Date();
        // Deliberately not touched. Whether the *handset* proved itself is a
        // different fact from whether Razorpay confirmed the money, and
        // collapsing the two would hide a build that never calls verify.
        break;

      case 'payment.failed':
        payment.razorpayPaymentId ??= entity.id ?? null;
        payment.failureReason = entity.error_description ?? 'payment failed';
        // A capture that already happened is not undone by a later failed
        // attempt on the same order — the patient simply tried twice.
        if (payment.status !== 'captured') payment.status = 'failed';
        break;

      case 'refund.processed':
      case 'refund.created':
        payment.refundedPaise = entity.amount ?? payment.amountPaise;
        payment.status = 'refunded';
        break;

      default:
        this.logger.log(`Webhook ${event.name} not handled; ignored.`);
        return;
    }

    if (event.id) payment.handledEventIds.push(event.id);
    await payment.save();

    if (payment.status === 'captured') await this.markConsultationPaid(payment);
  }

  /// Marks the consultation this payment settles as paid.
  ///
  /// Separate from the payment row because it is what the two appointment lists
  /// and the doctor's dashboard read: a held slot and a paid appointment look
  /// identical without it, and a doctor cannot tell which of the two people in
  /// their diary actually booked.
  /// Gives the money back for a consultation that never happened.
  ///
  /// This existed as a client method and nothing called it. So a patient who
  /// paid for an instant consultation that no doctor answered was simply kept
  /// out of pocket — while the app told them, in writing, that the money would
  /// be returned automatically. That sentence is true now.
  ///
  /// Only for consultations that ended **before any doctor took them**: an
  /// instant request that timed out unanswered, or one the patient withdrew
  /// while it was still searching. Both are cases where nothing was delivered
  /// and the platform is the reason. Scheduled bookings are deliberately not
  /// refunded from here — whether a missed or cancelled appointment is
  /// refundable is a business policy, and Neslife's published one says it is
  /// not, so it is not this method's call to make on the company's behalf.
  ///
  /// **Claimed before Razorpay is asked**, and put back if Razorpay refuses.
  /// The expiry sweep and a patient's cancel can both reach a consultation in
  /// the same second; the claim is what stops that becoming two refunds of one
  /// payment. The `refund.processed` webhook arriving later finds the row
  /// already refunded and changes nothing.
  ///
  /// Never throws. A consultation that has ended must end whether or not the
  /// refund went through — a failure is logged loudly for somebody to action,
  /// and the row stays `captured` so it is findable.
  async refundUnfulfilled(
    consultationId: Types.ObjectId | string,
    reason: string,
  ): Promise<boolean> {
    return this.claimAndRefund(
      { consultationId: new Types.ObjectId(String(consultationId)) },
      reason,
    );
  }

  /// How long a captured payment may sit unattached before it is refunded.
  ///
  /// An instant consultation is paid for first and filed a moment later, when
  /// the matching screen opens; the payment is attached to it then. One still
  /// unattached after half an hour belongs to a request that was never filed —
  /// the app crashed, the network dropped, the patient closed it on the success
  /// screen — and nothing will ever attach it. Half an hour is far past any real
  /// gap between paying and filing, and short enough that the patient is not
  /// left wondering for a day.
  static readonly unattachedRefundAfterMs = 30 * 60_000;

  /// Refunds payments that were taken and never became a consultation.
  ///
  /// The case `refundUnfulfilled` cannot reach, because it finds a payment
  /// through its consultation and these have none. `attachPaymentFor` in the
  /// consultations service names this exact state as the one a refund should
  /// be issued against — and until now nothing issued it.
  ///
  /// Scheduled bookings never land here: their consultation id is written on
  /// the order before checkout opens, so they are never unattached.
  async refundUnattached(): Promise<number> {
    if (!this.razorpay.isConfigured) return 0;

    const cutoff = new Date(Date.now() - PaymentsService.unattachedRefundAfterMs);

    const stranded = await this.payments
      .find({
        status: 'captured',
        consultationId: null,
        razorpayPaymentId: { $type: 'string' },
        createdAt: { $lt: cutoff },
      })
      .select('_id')
      .limit(50)
      .lean()
      .exec();

    let refunded = 0;
    for (const row of stranded) {
      const ok = await this.claimAndRefund(
        { _id: row._id, consultationId: null },
        'paid but no consultation was ever filed',
      );
      if (ok) refunded += 1;
    }

    return refunded;
  }

  /// The one place money goes back.
  ///
  /// **Claimed before Razorpay is asked**, and put back if Razorpay refuses. The
  /// expiry sweep, a patient's cancel and the unattached sweep can all reach one
  /// payment in the same second; the claim — a conditional update on
  /// `status: 'captured'` that only one of them can win — is what stops that
  /// becoming two refunds of one payment.
  ///
  /// Never throws. A failure is logged loudly for somebody to action by hand,
  /// and the row goes back to `captured` so it is findable.
  private async claimAndRefund(
    filter: Record<string, unknown>,
    reason: string,
  ): Promise<boolean> {
    if (!this.razorpay.isConfigured) return false;

    const claimed = await this.payments
      .findOneAndUpdate(
        {
          ...filter,
          status: 'captured',
          razorpayPaymentId: { $type: 'string' },
        },
        { $set: { status: 'refunded' } },
        { new: true },
      )
      .exec();

    if (!claimed?.razorpayPaymentId) return false;

    try {
      const refund = await this.razorpay.refund(claimed.razorpayPaymentId);

      claimed.refundedPaise = refund.amount ?? claimed.amountPaise;
      await claimed.save();

      this.logger.log(
        `refunded ${claimed.amountPaise / 100} INR, payment ` +
          `${claimed.razorpayPaymentId} (${reason}) — ${refund.id}`,
      );
      return true;
    } catch (error) {
      // Back to captured, so it is not mistaken for money already returned.
      await this.payments
        .updateOne({ _id: claimed._id }, { $set: { status: 'captured' } })
        .exec();

      this.logger.error(
        `REFUND FAILED for payment ${claimed.razorpayPaymentId} (${reason}): ` +
          `${String(error)} — refund this by hand from the Razorpay dashboard.`,
      );
      return false;
    }
  }

  private async markConsultationPaid(payment: PaymentDoc): Promise<void> {
    if (!payment.consultationId) return;

    // **Matched on `paidAt: null`, and that is what makes this safe to call
    // twice.** Verification and the webhook both confirm the same payment, and
    // routinely do — whichever arrives second matches nothing here and gets a
    // null back, so the booking is announced exactly once however many times
    // this runs.
    const consultation = await this.consultations
      .findOneAndUpdate(
        { _id: payment.consultationId, paidAt: null },
        {
          $set: {
            paidAt: new Date(),
            paymentId: payment._id,
            // Snapshotted here rather than read off the doctor at billing time,
            // for the same reason the order snapshots it: a doctor who raises
            // their fee tomorrow has not raised the price of today's call.
            fee: payment.amountPaise / 100,
          },
        },
        { new: true },
      )
      .exec();

    if (!consultation) return;

    // Only a booking has anything to announce. An instant consultation has no
    // date to confirm and nothing to be reminded about — it rings a doctor now,
    // and matching is what tells both sides about it.
    if (!consultation.scheduledAt) return;

    const doctor = await this.doctors.findById(payment.doctorId).exec();
    if (!doctor) return;

    await this.notifications.announceBooking({
      consultationId: String(consultation.id),
      startsAt: consultation.scheduledAt,
      patientUserId: consultation.patientUserId,
      // An anonymous booking stays anonymous in the tray too — the notification
      // is not a way round the alias.
      patientName: consultation.isAnonymous
        ? 'Anonymous patient'
        : consultation.patientName,
      doctorUserId: doctor.userId,
      doctorName: doctor.fullName,
    });

    this.logger.log(
      `consultation ${consultation.id} confirmed and announced against ` +
        `payment ${payment.razorpayOrderId}`,
    );
  }

  /// The doctor's fee plus the platform's, in whole rupees.
  private priceFor(doctor: DoctorDoc, mode: ConsultationMode): QuoteJson {
    // Audio falls back to the video fee, matching `Doctor.feeFor` in the app —
    // a doctor who set one price meant it for both. A stored 0 counts as no
    // fee: otherwise the patient would pay the platform fee alone.
    const consultationFee = feeForMode(doctor.fees, mode);

    if (consultationFee === null) {
      throw new BadRequestException({
        code: 'fee_not_set',
        message:
          'This doctor has not set a consultation fee yet. Please choose another doctor.',
      });
    }

    const platformFee = this.platformFee;

    return {
      consultationFee,
      platformFee,
      total: consultationFee + platformFee,
      currency: 'INR',
    };
  }

  private async findDoctor(doctorId: string): Promise<DoctorDoc> {
    if (!Types.ObjectId.isValid(doctorId)) throw this.doctorGone();

    const doctor = await this.doctors.findById(doctorId).exec();

    // One answer for "no such doctor" and "not approved", as elsewhere: a route
    // that tells the two apart is a route that reports who has applied.
    if (!doctor || doctor.verification?.status !== 'approved') {
      throw this.doctorGone();
    }

    return doctor;
  }

  private async findOwnConsultation(
    user: CurrentAppUser,
    id: string,
  ): Promise<ConsultationDoc> {
    if (!Types.ObjectId.isValid(id)) throw this.consultationGone();

    const consultation = await this.consultations.findById(id).exec();
    if (!consultation || !consultation.patientUserId.equals(user.objectId)) {
      throw this.consultationGone();
    }

    return consultation;
  }

  private assertConfigured(): void {
    if (this.razorpay.isConfigured) return;

    this.logger.error(
      'RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are not set in api/.env.',
    );
    throw new ServiceUnavailableException({
      code: 'payments_not_configured',
      message: 'Online payment is not available right now. Please try again later.',
    });
  }

  private doctorGone(): NotFoundException {
    return new NotFoundException({
      code: 'doctor_unavailable',
      message: 'That doctor is no longer available.',
    });
  }

  private consultationGone(): NotFoundException {
    return new NotFoundException({
      code: 'consultation_unknown',
      message: 'That appointment could not be found.',
    });
  }
}

/// What this service reads off a webhook's entity. A deliberately small slice
/// of what Razorpay sends — everything else on those objects is theirs.
interface WebhookEntity {
  id?: string;
  order_id?: string;
  amount?: number;
  method?: string;
  error_description?: string;
}

/// Digs the payment entity out of a webhook body.
///
/// Razorpay nests it differently per event: `payload.payment.entity` for a
/// payment event, `payload.refund.entity` alongside it for a refund, and
/// `payload.order.entity` on `order.paid`. The body is untyped input off the
/// network either way, so every step is checked rather than cast through.
function readPaymentEntity(payload: unknown): WebhookEntity | null {
  if (!payload || typeof payload !== 'object') return null;

  const container = payload as Record<string, unknown>;

  const payment = readEntity(container.payment);
  const refund = readEntity(container.refund);
  const order = readEntity(container.order);

  if (!payment && !refund && !order) return null;

  return {
    ...order,
    ...payment,
    // The refund's own amount wins where there is one: it is what was given
    // back, which may be less than what was paid.
    ...(refund?.amount === undefined ? {} : { amount: refund.amount }),
    // On `order.paid` the order is the entity carrying the id, and an order
    // does not have an `order_id` field pointing at itself.
    ...(order?.id && !payment?.order_id ? { order_id: order.id } : {}),
  };
}

/// Unwraps one `{ entity: {...} }` wrapper, reading only the fields above and
/// only when they are the type they should be. A string where a number belongs
/// is dropped rather than carried through to become `NaN` paise.
function readEntity(node: unknown): WebhookEntity | undefined {
  if (!node || typeof node !== 'object') return undefined;

  const entity = (node as { entity?: unknown }).entity;
  if (!entity || typeof entity !== 'object') return undefined;

  const source = entity as Record<string, unknown>;

  return {
    ...(typeof source.id === 'string' ? { id: source.id } : {}),
    ...(typeof source.order_id === 'string'
      ? { order_id: source.order_id }
      : {}),
    ...(typeof source.amount === 'number' ? { amount: source.amount } : {}),
    ...(typeof source.method === 'string' ? { method: source.method } : {}),
    ...(typeof source.error_description === 'string'
      ? { error_description: source.error_description }
      : {}),
  };
}
