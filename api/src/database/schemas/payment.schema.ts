import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

import type { ConsultationMode } from './consultation.schema';

/// One attempt to pay for one consultation.
///
/// Written when the order is created — before the patient has seen a payment
/// sheet — rather than when the money arrives, and that ordering is the whole
/// point. The record is what a webhook arriving out of nowhere is matched
/// against: Razorpay tells us an order was paid, and without a row saying what
/// that order was *for*, the notification is an amount with nobody attached.
///
/// It is also the answer to the question the app cannot answer for itself.
/// A client reporting "payment succeeded" is a client making a claim; this row,
/// with `signatureVerified` set by the server, is the platform's own record of
/// whether it was true.

/// Where a payment has got to.
///
///  * `created`   — an order exists at Razorpay. Nothing has been paid.
///  * `paid`      — the checkout signature verified. The consultation may go
///                  ahead; the money is authorised but settlement is Razorpay's
///                  own business and arrives on the webhook.
///  * `captured`  — `payment.captured` confirmed it server-to-server. The only
///                  status that does not depend on something a handset said.
///  * `failed`    — refused, or abandoned and later expired.
///  * `refunded`  — given back, in whole or in part.
export type PaymentStatus =
  | 'created'
  | 'paid'
  | 'captured'
  | 'failed'
  | 'refunded';

export const PAYMENT_STATUSES: readonly PaymentStatus[] = [
  'created',
  'paid',
  'captured',
  'failed',
  'refunded',
];

@Schema({ collection: 'payments', timestamps: true })
export class Payment {
  /// Razorpay's order id, `order_ABC123`. Unique, and the key a webhook is
  /// matched on — it is the one identifier that exists before any money moves
  /// and therefore the only one both sides can agree on from the start.
  @Prop({ type: String, required: true, unique: true })
  razorpayOrderId!: string;

  /// `pay_ABC123`, once there is a payment.
  ///
  /// **Absent rather than null** until one exists, and the index below is
  /// partial rather than sparse. The two go together, and getting it wrong took
  /// payments down completely: `sparse` skips documents where the field is
  /// *missing*, but `default: null` writes the key on every row, so every
  /// unpaid order was indexed under the same `null`. The first abandoned
  /// checkout claimed it and every `POST /payments/order` after that died on
  /// `E11000 duplicate key ... razorpayPaymentId: null` — a 500 on the second
  /// booking anybody ever attempted, which read from the app as "Something
  /// went wrong" with no way past it.
  @Prop({ type: String, default: undefined })
  razorpayPaymentId?: string | null;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  patientUserId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Doctor', required: true })
  doctorId!: Types.ObjectId;

  /// The consultation this paid for, attached once one exists.
  ///
  /// Null while the order is being created, because for a booked appointment
  /// the slot is held *after* the order and for an instant one there is no row
  /// until a doctor answers. A payment with no consultation against it after
  /// the fact is precisely the case worth finding, which a null here makes
  /// findable.
  @Prop({ type: Types.ObjectId, ref: 'Consultation', default: null })
  consultationId!: Types.ObjectId | null;

  @Prop({ type: String, required: true, enum: ['video', 'audio'] })
  mode!: ConsultationMode;

  /// The doctor's own fee, in whole rupees, as it stood when the order was
  /// created. Snapshotted for the same reason `Consultation.fee` is: a doctor
  /// who raises their price tomorrow has not raised the price of this order.
  @Prop({ type: Number, required: true, min: 0 })
  consultationFee!: number;

  @Prop({ type: Number, required: true, min: 0 })
  platformFee!: number;

  /// What Razorpay was actually asked for, in **paise**.
  ///
  /// Paise rather than rupees because that is the unit the order was created in,
  /// and a webhook reports paise. Storing rupees and multiplying on comparison
  /// is how a ₹8.50 fee becomes an amount that never matches anything.
  @Prop({ type: Number, required: true, min: 100 })
  amountPaise!: number;

  @Prop({ type: String, default: 'INR' })
  currency!: string;

  @Prop({
    type: String,
    required: true,
    enum: PAYMENT_STATUSES,
    default: 'created',
  })
  status!: PaymentStatus;

  /// True once the server has recomputed the checkout HMAC and it matched.
  ///
  /// The single field that separates "the app told us it paid" from "we
  /// checked". Nothing downstream should treat a payment as good on `status`
  /// alone without this or a webhook capture behind it.
  @Prop({ type: Boolean, default: false })
  signatureVerified!: boolean;

  /// `upi`, `card`, `netbanking`… Reported by the webhook, not by the app: the
  /// app never learns which one the patient tapped inside Razorpay's sheet.
  @Prop({ type: String, default: null })
  method!: string | null;

  /// Razorpay's own description of why a payment failed, kept verbatim for
  /// support to quote. Not shown to patients — it is written for an integrator.
  @Prop({ type: String, default: null })
  failureReason!: string | null;

  @Prop({ type: Number, default: 0, min: 0 })
  refundedPaise!: number;

  @Prop({ type: Date, default: null })
  verifiedAt!: Date | null;

  @Prop({ type: Date, default: null })
  capturedAt!: Date | null;

  /// Every webhook event id already applied to this row.
  ///
  /// Razorpay retries a webhook until it gets a 2xx, and a retry after a
  /// timeout is the normal case rather than the exotic one — so the same
  /// `payment.captured` arrives two or three times. Recording what has been
  /// seen makes re-applying it a no-op instead of a second refund.
  @Prop({ type: [String], default: [] })
  handledEventIds!: string[];
}

export type PaymentDoc = HydratedDocument<Payment>;

export const PaymentSchema = SchemaFactory.createForClass(Payment);

// The patient's own receipts, newest first.
PaymentSchema.index({ patientUserId: 1, createdAt: -1 });

// "What was paid for this consultation" — read when a booking is confirmed and
// when support is asked why a call happened that nobody was charged for.
PaymentSchema.index({ consultationId: 1 });

// Sweeping orders that were created and never paid.
PaymentSchema.index({ status: 1, createdAt: 1 });

// One row per Razorpay payment — but only once there *is* one.
//
// Partial, not sparse. A sparse unique index still indexes a field explicitly
// set to null, so it permits exactly one unpaid order in the whole collection;
// this one only considers rows where the id is actually a string. See the field
// above for what that cost.
//
// Declared here rather than on the field so the filter travels with it: an
// index this subtle is one somebody will otherwise "simplify" back to
// `unique: true` in a year.
PaymentSchema.index(
  { razorpayPaymentId: 1 },
  {
    unique: true,
    partialFilterExpression: { razorpayPaymentId: { $type: 'string' } },
  },
);
