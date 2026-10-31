import mongoose from 'mongoose';

/// One document per person who has ever verified a phone number.
///
/// Identity only. The patient and doctor records live in their own collections
/// and reference this `_id`, which is a Mongo ObjectId.
const userSchema = new mongoose.Schema(
  {
    // E.164, e.g. `+919876543210`. The unique index is what makes the verify
    // step idempotent: a returning user matches their existing document
    // instead of creating a second one.
    phone: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      match: /^\+[1-9]\d{7,14}$/,
    },

    // Set at first sign-in from the journey chosen on the landing screen.
    // Nullable because the OTP flow can complete before a role is known.
    role: {
      type: String,
      enum: ['patient', 'doctor', null],
      default: null,
    },

    // A record of the last successful sign-in, not of an open session — so
    // sign-out deliberately leaves it alone.
    lastLoginAt: { type: Date },
  },
  { timestamps: true },
);

/// The shape the app receives. Keeps `__v` — and anything added here later —
/// from leaking into the API by default.
userSchema.methods.toPublicJson = function toPublicJson() {
  return {
    id: this._id.toString(),
    phone: this.phone,
    role: this.role,
    createdAt: this.createdAt,
    lastLoginAt: this.lastLoginAt,
  };
};

export const User = mongoose.model('User', userSchema);
