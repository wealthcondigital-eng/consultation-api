import { config } from '../config/env.js';
import { createMemoryStore } from './memory-store.js';

/// The one place that knows where data lives.
///
/// Everything above this — the OTP service, the routes, the auth middleware —
/// talks to the interface below and never to Mongoose. Swapping `STORAGE` from
/// `memory` to `mongo` is therefore the whole migration.
///
/// The interface:
///
///   otp.create({ verificationId, phone, codeHash, expiresAt, purgeAt }) -> record
///   otp.findByVerificationId(id)                                        -> record | null
///   otp.update(verificationId, { attempts, consumedAt })                -> void
///   otp.recentForPhone(phone, since, limit)                             -> record[] newest first
///
///   users.findByPhone(phone)        -> user | null
///   users.findById(id)              -> user | null
///   users.create({ phone, role })   -> user
///   users.recordLogin(id)           -> user
///
///   deletions.findActive(phone)     -> { reinstateAfter } | null
///
/// A `record` is `{ verificationId, phone, codeHash, expiresAt, purgeAt,
/// attempts, consumedAt, createdAt }`; a `user` is `{ id, phone, role,
/// createdAt, lastLoginAt }`. Plain objects in both cases, so nothing
/// downstream depends on a Mongoose document.

let current = null;

/// Builds the store named by `STORAGE` and makes it the current one.
///
/// Returns a `close()` the caller runs on shutdown — a no-op for the in-memory
/// store, and the database disconnect for Mongo.
export async function initStore() {
  if (config.storage === 'memory') {
    current = createMemoryStore();
    console.log('[store] in-memory - nothing is written to disk');
    return async () => {};
  }

  // Imported lazily so `mongoose` is never loaded, and no connection is
  // attempted, while running on the in-memory store.
  const [{ connectMongo, disconnectMongo }, { createMongoStore }] =
    await Promise.all([
      import('../db/mongo.js'),
      import('./mongo-store.js'),
    ]);

  await connectMongo();
  current = createMongoStore();

  return disconnectMongo;
}

/// Replaces the current store. For tests, which run the same suite against
/// both implementations.
export function setStore(store) {
  current = store;
}

export function getStore() {
  if (!current) {
    throw new Error('The store has not been initialised. Call initStore().');
  }
  return current;
}
