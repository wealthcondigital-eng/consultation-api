import mongoose from 'mongoose';

/// One document per code sent. The app holds only the `verificationId`; the
/// code itself never leaves this collection, and only as a digest.
const otpRequestSchema = new mongoose.Schema(
  {
    // Handed to the app and passed back on verify. Opaque and single-use, so
    // a stolen id is worth nothing without the code that goes with it.
    verificationId: { type: String, required: true, unique: true },

    // E.164. Indexed because both rate limits below count by phone number.
    phone: { type: String, required: true, index: true },

    // HMAC-SHA256, never the digits. A four-digit code is guessable from its
    // digest offline, which is why `attempts` — not the hash — is the real
    // defence; the digest just keeps live codes out of a database dump.
    codeHash: { type: String, required: true },

    expiresAt: { type: Date, required: true },

    // When Mongo may delete the document, which is what keeps this collection
    // from growing without bound.
    //
    // Deliberately separate from `expiresAt`: an expired code still has to be
    // *countable* for the send-rate window, which outlives it. Set to whichever
    // of the two windows is longer.
    purgeAt: { type: Date, required: true },

    // Wrong guesses so far. At `OTP_MAX_ATTEMPTS` the document is spent.
    attempts: { type: Number, default: 0 },

    // Set the moment a code is accepted, so the same code cannot be replayed.
    consumedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// `expireAfterSeconds: 0` means "delete once the date in this field passes".
otpRequestSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

// Backs the "how many codes has this number asked for lately" query and the
// resend cooldown, both of which read the newest documents for one phone.
otpRequestSchema.index({ phone: 1, createdAt: -1 });

export const OtpRequest = mongoose.model('OtpRequest', otpRequestSchema);
