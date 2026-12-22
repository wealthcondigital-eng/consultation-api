import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

/// One Play Integrity check: what Play said about the app and phone behind a
/// login, booking or payment request.
///
/// Log only. Nothing reads these rows to refuse anyone; they exist so the
/// decision to enforce can be made from real numbers (how many genuine users
/// would a rule have blocked?). The Express login service writes the same
/// collection with the same fields; see `server/src/models/integrity-check.js`.
///
/// Kept 90 days, then Mongo removes the row itself.
@Schema({ collection: 'integrity_checks', timestamps: { createdAt: true, updatedAt: false } })
export class IntegrityCheck {
  /// `otp_request`, `login`, `booking_instant`, `booking_schedule`,
  /// `payment_order`, `payment_verify`.
  @Prop({ required: true, index: true })
  action!: string;

  @Prop({ type: Types.ObjectId, default: null, index: true })
  userId!: Types.ObjectId | null;

  /// SHA-256 of the phone, for the login routes where there is no user yet.
  @Prop({ type: String, default: null })
  phoneHash!: string | null;

  /// `pass` / `fail`: Play answered. `missing`: the app sent no token (old
  /// version, iPhone, Play unavailable; see `clientError`). `error`: we could
  /// not ask Google (see `reasons`).
  @Prop({ required: true, enum: ['pass', 'fail', 'missing', 'error'], index: true })
  outcome!: 'pass' | 'fail' | 'missing' | 'error';

  @Prop({ type: [String], default: [] })
  reasons!: string[];

  /// Why the app could not get a token, as it reported in `X-Integrity-Error`.
  @Prop({ type: String, default: null })
  clientError!: string | null;

  @Prop({ type: String, default: null }) appRecognition!: string | null;
  @Prop({ type: String, default: null }) appLicensing!: string | null;
  @Prop({ type: [String], default: [] }) deviceRecognition!: string[];
  @Prop({ type: String, default: null }) deviceActivity!: string | null;
  @Prop({ type: String, default: null }) playProtect!: string | null;
  @Prop({ type: [String], default: [] }) appsDetected!: string[];
  @Prop({ type: String, default: null }) versionCode!: string | null;

  /// The HTTP status the request itself ended with.
  @Prop({ type: Number, default: null })
  status!: number | null;

  createdAt!: Date;
}

export type IntegrityCheckDoc = HydratedDocument<IntegrityCheck>;
export const IntegrityCheckSchema = SchemaFactory.createForClass(IntegrityCheck);

IntegrityCheckSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });
