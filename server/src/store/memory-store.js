import crypto from 'node:crypto';

/// Process-memory implementation of the store interface in `./index.js`.
///
/// Lets the OTP flow run — and real messages go out through SMS India Hub —
/// before any database exists. The trade is stated plainly: **everything is
/// lost when the server restarts.** A signed-in phone simply has to request a
/// new code, which is why this is survivable for login and would not be for
/// consultations or payments.
///
/// Nothing here is shared between processes either, so this is a single-server
/// arrangement. Both limitations disappear with `STORAGE=mongo`.
export function createMemoryStore() {
  /** @type {Map<string, object>} verificationId -> record */
  const otpRequests = new Map();
  /** @type {Map<string, object>} user id -> user */
  const usersById = new Map();
  /** @type {Map<string, string>} phone -> user id */
  const userIdsByPhone = new Map();

  /// Stands in for Mongo's TTL index. Swept on write rather than on a timer:
  /// a timer would keep the process alive and would have to be cleaned up in
  /// tests, and the collection only grows on writes anyway.
  function purgeExpired() {
    const now = Date.now();
    for (const [id, record] of otpRequests) {
      if (record.purgeAt.getTime() <= now) otpRequests.delete(id);
    }
  }

  return {
    otp: {
      async create(record) {
        purgeExpired();

        const stored = {
          ...record,
          attempts: 0,
          consumedAt: null,
          createdAt: new Date(),
        };
        otpRequests.set(record.verificationId, stored);
        return { ...stored };
      },

      async findByVerificationId(verificationId) {
        const record = otpRequests.get(verificationId);
        if (!record) return null;
        // Copied out, so a caller mutating the result cannot change stored
        // state behind `update`'s back — matching how the Mongo store behaves.
        return { ...record };
      },

      async update(verificationId, changes) {
        const record = otpRequests.get(verificationId);
        if (record) Object.assign(record, changes);
      },

      async recentForPhone(phone, since, limit) {
        return [...otpRequests.values()]
          .filter(
            (record) => record.phone === phone && record.createdAt >= since,
          )
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(0, limit)
          .map((record) => ({ ...record }));
      },
    },

    users: {
      async findByPhone(phone) {
        const id = userIdsByPhone.get(phone);
        return id ? { ...usersById.get(id) } : null;
      },

      async findById(id) {
        const user = usersById.get(id);
        return user ? { ...user } : null;
      },

      async create({ phone, role = null }) {
        // Shaped like a Mongo ObjectId so ids look the same either side of the
        // migration, and so nothing downstream starts depending on the format.
        const id = crypto.randomBytes(12).toString('hex');
        const user = {
          id,
          phone,
          role,
          createdAt: new Date(),
          lastLoginAt: null,
        };

        usersById.set(id, user);
        userIdsByPhone.set(phone, id);
        return { ...user };
      },

      async recordLogin(id) {
        const user = usersById.get(id);
        if (!user) return null;

        user.lastLoginAt = new Date();
        return { ...user };
      },
    },

    deletions: {
      // Always null. Deletions are written by the consultation API against
      // Mongo, and a build running on the in-memory store has no API beside it
      // to write one — so there is nothing to find rather than nothing
      // implemented.
      async findActive() {
        return null;
      },
    },
  };
}
