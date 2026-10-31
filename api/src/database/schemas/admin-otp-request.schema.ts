import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

/// One document per code sent to an administrator.
///
/// A port of `server/src/models/otp-request.js` into this service, in its own
/// collection rather than shared with the app's. The two are deliberately not
/// the same store: a code that logs a patient into the app must never be
/// presentable to the approval queue, and the cheapest way to guarantee that is
/// to give them no rows in common.
///
/// The console holds only the `verificationId`; the code itself never leaves
/// this collection, and only as a digest.
@Schema({ collection: 'admin_otp_requests', timestamps: true })
export class AdminOtpRequest {
  /// Handed to the console and passed back on verify. Opaque and single-use, so
  /// a stolen id is worth nothing without the code that goes with it.
  @Prop({ required: true, unique: true })
  verificationId!: string;

  /// E.164. Indexed because both rate limits count by phone number.
  @Prop({ required: true, index: true })
  phone!: string;

  /// HMAC-SHA256, never the digits. A four-digit code is guessable from its
  /// digest offline, which is why `attempts` — not the hash — is the real
  /// defence; the digest just keeps live codes out of a database dump.
  @Prop({ required: true })
  codeHash!: string;

  @Prop({ type: Date, required: true })
  expiresAt!: Date;

  /// When Mongo may delete the document, which is what keeps this collection
  /// from growing without bound.
  ///
  /// Deliberately separate from `expiresAt`: an expired code still has to be
  /// *countable* for the send-rate window, which outlives it. Set to whichever
  /// of the two windows is longer.
  @Prop({ type: Date, required: true })
  purgeAt!: Date;

  /// Wrong guesses so far. At `otp.maxAttempts` the document is spent.
  @Prop({ required: true, default: 0 })
  attempts!: number;

  /// Set the moment a code is accepted, so the same code cannot be replayed.
  @Prop({ type: Date, default: null })
  consumedAt!: Date | null;

  createdAt!: Date;
}

export type AdminOtpRequestDoc = HydratedDocument<AdminOtpRequest>;
export const AdminOtpRequestSchema = SchemaFactory.createForClass(AdminOtpRequest);

// `expireAfterSeconds: 0` means "delete once the date in this field passes".
AdminOtpRequestSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

// Backs the "how many codes has this number asked for lately" query and the
// resend cooldown, both of which read the newest documents for one phone.
AdminOtpRequestSchema.index({ phone: 1, createdAt: -1 });
