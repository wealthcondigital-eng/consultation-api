import mongoose from 'mongoose';

/// One Play Integrity check on a login request. Log only.
///
/// The same collection and fields as the API's
/// `api/src/database/schemas/integrity-check.schema.ts`, which documents each
/// field; the two services share one database, so keep them in step.
const integrityCheckSchema = new mongoose.Schema(
  {
    action: { type: String, required: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
    phoneHash: { type: String, default: null },
    outcome: {
      type: String,
      required: true,
      enum: ['pass', 'fail', 'missing', 'error'],
      index: true,
    },
    reasons: { type: [String], default: [] },
    clientError: { type: String, default: null },
    appRecognition: { type: String, default: null },
    appLicensing: { type: String, default: null },
    deviceRecognition: { type: [String], default: [] },
    deviceActivity: { type: String, default: null },
    playProtect: { type: String, default: null },
    appsDetected: { type: [String], default: [] },
    versionCode: { type: String, default: null },
    status: { type: Number, default: null },
  },
  {
    collection: 'integrity_checks',
    timestamps: { createdAt: true, updatedAt: false },
  },
);

// Kept 90 days. Must match the API schema's TTL, or the two services fight
// over the index on startup.
integrityCheckSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

export const IntegrityCheck = mongoose.model('IntegrityCheck', integrityCheckSchema);
