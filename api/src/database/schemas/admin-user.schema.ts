import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

/// An administrator who may review registrations.
///
/// A **separate collection** from `users`, and that is the whole point. The
/// patient and doctor apps sign in with a phone OTP; a console that can approve
/// someone to practise medicine signs in with an email and a password. An
/// `isAdmin` flag on the OTP user would put the approval queue one credential
/// away from anyone who can receive an SMS.
///
/// **On the phone sign-in added below.** The paragraph above is still the rule,
/// and `phone` does not break it. The number is a property of an administrator
/// record that somebody with database access had to put there — it is not a way
/// *in*. Receiving an SMS proves control of a number that is already on the
/// roster; it does not add anyone to the roster. The failure this collection
/// exists to prevent — "anyone who can receive an SMS reaches the approval
/// queue" — needs an account to be creatable from a phone number, and none is.
///
/// Two consequences follow, and both are enforced in `AdminOtpService`:
/// a number not on an active administrator never receives a code, and the
/// request endpoint answers identically either way so it cannot be used to
/// discover which numbers are administrators.
export type AdminRole = 'reviewer' | 'auditor' | 'owner';

@Schema({ collection: 'admin_users', timestamps: true })
export class AdminUser {
  @Prop({ required: true, unique: true, lowercase: true, trim: true })
  email!: string;

  /// Argon2id. Never a plaintext or reversible column — see `AdminAuthService`.
  @Prop({ required: true })
  passwordHash!: string;

  @Prop({ required: true, trim: true })
  fullName!: string;

  /// E.164, or null for an administrator who signs in by email only.
  ///
  /// `sparse` so the uniqueness applies to the numbers that exist rather than
  /// treating every account without one as a duplicate `null` — without it,
  /// the second email-only administrator fails to save.
  @Prop({ type: String, default: null, unique: true, sparse: true, trim: true })
  phone!: string | null;

  @Prop({ required: true, enum: ['reviewer', 'auditor', 'owner'], default: 'reviewer' })
  role!: AdminRole;

  /// Cleared to false instead of deleting the row: decisions in
  /// `verification_events` reference this administrator, and an audit trail
  /// pointing at a deleted document is not an audit trail.
  @Prop({ required: true, default: true })
  isActive!: boolean;

  @Prop({ type: Date, default: null })
  lastLoginAt!: Date | null;

  /// Not yet used. Required before production — an email and a password alone
  /// are thin protection for an account that can approve a doctor.
  @Prop({ type: String, default: null })
  totpSecret!: string | null;
}

export type AdminUserDoc = HydratedDocument<AdminUser>;
export const AdminUserSchema = SchemaFactory.createForClass(AdminUser);

/// Whether this role may record a decision. An auditor sees the same screens
/// with the actions withheld.
export function canDecide(role: AdminRole): boolean {
  return role === 'reviewer' || role === 'owner';
}
