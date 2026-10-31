import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

/// One document per person who has ever verified a phone number.
///
/// A direct port of `../server/src/models/user.js`, deliberately unchanged in
/// shape: the same collection, the same field names, the same unique index. The
/// Express service and this one can therefore run against the same database
/// during the migration, which is what makes porting the OTP flow a separate,
/// reversible step rather than a cutover.
///
/// Identity only. The patient and doctor records live in their own collections
/// and reference this `_id`.
@Schema({ collection: 'users', timestamps: true })
export class User {
  /// E.164, e.g. `+919876543210`. The unique index is what makes the verify
  /// step idempotent: a returning user matches their existing document instead
  /// of creating a second one.
  @Prop({
    required: true,
    unique: true,
    trim: true,
    match: /^\+[1-9]\d{7,14}$/,
  })
  phone!: string;

  /// Set at first sign-in from the journey chosen on the landing screen.
  /// Nullable because the OTP flow can complete before a role is known.
  @Prop({ type: String, enum: ['patient', 'doctor', null], default: null })
  role!: 'patient' | 'doctor' | null;

  /// A record of the last successful sign-in, not of an open session — so
  /// sign-out deliberately leaves it alone.
  @Prop({ type: Date, default: null })
  lastLoginAt!: Date | null;
}

export type UserDoc = HydratedDocument<User>;
export const UserSchema = SchemaFactory.createForClass(User);
