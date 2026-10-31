import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { createHash } from 'node:crypto';
import { HydratedDocument } from 'mongoose';

/// A number that asked to be forgotten, and when it may sign up again.
///
/// The one thing that outlives a deleted account, and it exists for two
/// reasons that pull in opposite directions. Deletion has to be real — the
/// patient record, the avatar and the identity row all go. But a service that
/// forgets *completely* cannot honour a cooling-off period, and an account that
/// can be deleted and recreated in the same minute is a way to wipe a
/// consultation history on demand.
///
/// The compromise is this row: **no phone number, only a hash of one**. It can
/// answer "has this number been deleted recently" and nothing else. It cannot
/// be read back into a number, listed as a set of customers, or joined to
/// anything — a deleted user leaves no name, no record, and no way to find out
/// who they were.
@Schema({ collection: 'deleted_accounts', timestamps: true })
export class DeletedAccount {
  /// SHA-256 of the E.164 number. See the class comment for why it is not the
  /// number itself.
  @Prop({ required: true, unique: true, index: true })
  phoneHash!: string;

  @Prop({ type: Date, required: true })
  deletedAt!: Date;

  /// When a new account may be opened on this number again.
  ///
  /// A TTL index removes the row itself at this moment, so the cooling-off
  /// period and the lifetime of the record are the same thing. Nothing has to
  /// sweep it, and the row cannot outlive its only purpose.
  @Prop({ type: Date, required: true })
  reinstateAfter!: Date;

  /// Which side of the app the account was. Kept because it is not identifying
  /// on its own and it is the only thing that makes the deletion count
  /// meaningful when somebody asks how many doctors left.
  @Prop({ type: String, enum: ['patient', 'doctor', null], default: null })
  role!: 'patient' | 'doctor' | null;
}

export type DeletedAccountDoc = HydratedDocument<DeletedAccount>;
export const DeletedAccountSchema =
  SchemaFactory.createForClass(DeletedAccount);

// Mongo removes the row the moment `reinstateAfter` passes. `expireAfterSeconds
// : 0` means "at the date in this field", not "immediately".
DeletedAccountSchema.index({ reinstateAfter: 1 }, { expireAfterSeconds: 0 });

/// How long a number is held before it may open a new account.
///
/// A day. Long enough that deleting to escape a consultation history is not a
/// thing anyone does casually; short enough that somebody who changed their
/// mind is not locked out of healthcare for a week.
export const REINSTATE_AFTER_MS = 24 * 60 * 60 * 1000;

/// The lookup key for a phone number.
///
/// Shared so the Express auth service and this one agree; they hash the same
/// way or the block never matches and the cooling-off period silently does
/// nothing. See `server/src/services/deleted-accounts.js`.
export function hashPhone(phone: string): string {
  return createHash('sha256').update(phone.trim()).digest('hex');
}
