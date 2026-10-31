import { DeletedAccount, hashPhone } from '../models/deleted-account.js';
import { OtpRequest } from '../models/otp-request.js';
import { User } from '../models/user.js';

/// MongoDB implementation of the store interface in `./index.js`.
///
/// Mongoose documents are converted to plain objects at this boundary, so
/// nothing above the store can accidentally depend on a document method and
/// break when running against the in-memory store.

function toRecord(document) {
  if (!document) return null;

  return {
    verificationId: document.verificationId,
    phone: document.phone,
    codeHash: document.codeHash,
    expiresAt: document.expiresAt,
    purgeAt: document.purgeAt,
    attempts: document.attempts,
    consumedAt: document.consumedAt,
    createdAt: document.createdAt,
  };
}

function toUser(document) {
  if (!document) return null;

  return {
    id: document._id.toString(),
    phone: document.phone,
    role: document.role,
    createdAt: document.createdAt,
    lastLoginAt: document.lastLoginAt,
  };
}

export function createMongoStore() {
  return {
    otp: {
      async create(record) {
        return toRecord(await OtpRequest.create(record));
      },

      async findByVerificationId(verificationId) {
        return toRecord(await OtpRequest.findOne({ verificationId }).lean());
      },

      async update(verificationId, changes) {
        await OtpRequest.updateOne({ verificationId }, changes);
      },

      async recentForPhone(phone, since, limit) {
        const rows = await OtpRequest.find({
          phone,
          createdAt: { $gte: since },
        })
          .sort({ createdAt: -1 })
          .limit(limit)
          .lean();

        return rows.map(toRecord);
      },
    },

    users: {
      async findByPhone(phone) {
        return toUser(await User.findOne({ phone }).lean());
      },

      async findById(id) {
        // `findById` throws on a malformed id rather than returning null, and
        // a bad id in a token should read as "not signed in", not a 500.
        try {
          return toUser(await User.findById(id).lean());
        } catch {
          return null;
        }
      },

      async create({ phone, role = null }) {
        return toUser(await User.create({ phone, role }));
      },

      async recordLogin(id) {
        return toUser(
          await User.findByIdAndUpdate(
            id,
            { lastLoginAt: new Date() },
            { new: true },
          ).lean(),
        );
      },
    },

    deletions: {
      async findActive(phone) {
        const row = await DeletedAccount.findOne({
          phoneHash: hashPhone(phone),
        }).lean();

        if (!row) return null;

        // The TTL index removes the row when `reinstateAfter` passes, but Mongo
        // sweeps on its own schedule — up to a minute late, sometimes more. The
        // date is checked here so the block ends exactly when it says it does,
        // rather than whenever the sweeper next runs.
        if (row.reinstateAfter.getTime() <= Date.now()) return null;

        return { reinstateAfter: row.reinstateAfter };
      },
    },
  };
}
