// One-off: empty the app-user side of the database so sign-up starts clean.
//
// Deletes every person who has ever verified a phone number, together with
// everything that hangs off their `_id`. Deliberately leaves the administrator
// roster alone — those accounts carry password hashes, they are not created by
// the OTP flow, and dropping them locks you out of the admin panel.
//
//   WIPED  users, patients, doctors, consultations,
//          doctor_bank_accounts, verification_events, otprequests
//   KEPT   admin_users, admin_otp_requests
//
// Empties the collections; does not drop them. The distinction matters: a drop
// takes the indexes with it, and the unique index on `users.phone` is what makes
// OTP verify idempotent. A returning caller would start minting a second
// identity document per sign-in with that index gone.
//
// Must run from a machine Atlas allows. Only the production VM is on the access
// list, so in practice that means on the server, from the directory holding that
// service's .env and node_modules:
//
//   cd /path/to/consultation_api/api
//   node ../scripts/wipe-users.mjs          # dry run — counts only, deletes nothing
//   node ../scripts/wipe-users.mjs --yes    # actually delete
//
// There is no undo. The dry run is the default for that reason.
import fs from 'node:fs';
import { createRequire } from 'node:module';

// The driver is resolved from the *working* directory, not from beside this
// file. `scripts/` has no node_modules of its own, so a bare `import` would
// look next to the script rather than next to the .env it is being pointed at,
// and the run would die on the import before it ever read a URI.
const { MongoClient } = createRequire(`${process.cwd()}/`)('mongodb');

// Order is not load-bearing — nothing here is transactional and the whole set
// goes — but it reads child-before-parent so a half-finished run (a dropped
// connection, a Ctrl-C) leaves orphans pointing up rather than dangling refs
// pointing down at rows that are already gone.
const WIPE = [
  'verification_events',
  'doctor_bank_accounts',
  'consultations',
  'doctors',
  'patients',
  'otprequests',
  'users',
];

// Not merely "not wiped" — actively protected. Listed so the audit below can
// tell a collection we chose to keep from one nobody has considered yet.
const KEEP = ['admin_users', 'admin_otp_requests'];

const confirmed = process.argv.includes('--yes');

const env = fs.readFileSync('.env', 'utf8');
const uri = env.match(/^MONGODB_URI=(.+)$/m)?.[1].trim();
if (!uri) {
  throw new Error('MONGODB_URI not found in ./.env — run this from the api directory.');
}

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
await client.connect();

try {
  const db = client.db();
  const present = (await db.listCollections().toArray()).map((c) => c.name);

  console.log(`database: ${db.databaseName}`);
  console.log(confirmed ? 'mode:     DELETE\n' : 'mode:     dry run (pass --yes to delete)\n');

  // A collection added to the app after this script was written would otherwise
  // be skipped in silence — and if it references a user, silence is the wrong
  // answer. Name it and let the operator decide.
  const unknown = present.filter((n) => !WIPE.includes(n) && !KEEP.includes(n));
  if (unknown.length) {
    console.log('NOT in either list — check whether these reference a user:');
    for (const name of unknown) {
      console.log(`  ${name.padEnd(22)} ${await db.collection(name).countDocuments()}`);
    }
    console.log();
  }

  let total = 0;
  for (const name of WIPE) {
    if (!present.includes(name)) {
      console.log(`  ${name.padEnd(22)} — absent, skipped`);
      continue;
    }
    const collection = db.collection(name);
    const before = await collection.countDocuments();

    if (!confirmed) {
      console.log(`  ${name.padEnd(22)} ${before} would be deleted`);
      total += before;
      continue;
    }

    // deleteMany, not drop: see the note on indexes at the top.
    const { deletedCount } = await collection.deleteMany({});
    const after = await collection.countDocuments();
    console.log(`  ${name.padEnd(22)} ${deletedCount} deleted, ${after} remaining`);
    total += deletedCount;
  }

  console.log(`\nkept:`);
  for (const name of KEEP) {
    const count = present.includes(name) ? await db.collection(name).countDocuments() : 0;
    console.log(`  ${name.padEnd(22)} ${count} untouched`);
  }

  console.log(
    confirmed
      ? `\nDone. ${total} documents deleted. The next phone to verify gets a fresh user.`
      : `\nDry run. ${total} documents would be deleted. Re-run with --yes to do it.`,
  );
} finally {
  await client.close();
}
