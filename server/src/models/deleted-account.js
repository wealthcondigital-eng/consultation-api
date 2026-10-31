import crypto from 'node:crypto';
import mongoose from 'mongoose';

/// A number that asked to be forgotten, and when it may sign up again.
///
/// Written by the consultation API when a patient deletes their account (see
/// `api/src/patients/patients.service.ts`), and only ever **read** here: this
/// service's job is to refuse a new code to a number still inside its
/// cooling-off period.
///
/// Deliberately the same collection and the same field names as the API's
/// schema, because the two run against one database. If they drift, the block
/// silently stops matching and the cooling-off period quietly does nothing —
/// which is the failure mode worth designing against, since nothing visibly
/// breaks.
///
/// **No phone number on it, only a hash.** A deleted account leaves no name and
/// no record; this row can answer "has this number been deleted recently" and
/// nothing else.
const deletedAccountSchema = new mongoose.Schema(
  {
    phoneHash: { type: String, required: true, unique: true, index: true },
    deletedAt: { type: Date, required: true },

    // Mongo removes the row itself at this moment — `expireAfterSeconds: 0`
    // means "at the date in this field". The cooling-off period and the
    // lifetime of the record are therefore the same thing.
    reinstateAfter: { type: Date, required: true, expires: 0 },

    role: { type: String, enum: ['patient', 'doctor', null], default: null },
  },
  { timestamps: true, collection: 'deleted_accounts' },
);

export const DeletedAccount = mongoose.model(
  'DeletedAccount',
  deletedAccountSchema,
);

/// The lookup key for a phone number.
///
/// Must match `hashPhone` in the API's `deleted-account.schema.ts` exactly —
/// plain SHA-256 of the trimmed E.164 string, no salt, no secret. A keyed
/// digest would be better at resisting a dictionary of phone numbers, and it is
/// not an option: two processes would have to share the key, and the one that
/// got it wrong would fail open.
export function hashPhone(phone) {
  return crypto.createHash('sha256').update(String(phone).trim()).digest('hex');
}
