// Empty every app-user record so the platform starts clean.
//
// Deletes every person who has ever verified a phone number — patients,
// doctors (including the Play-review demo doctor), their consultations,
// payments, notifications, device tokens, reports, certificates, photos and
// call recordings. The files live in GridFS inside this database
// (`doctor_documents.*`, `recordings.*`), so emptying those collections is
// what deletes the files themselves.
//
// Deliberately KEPT — they are not app users, and losing them breaks things:
//
//   admin_users         the admin console roster (password hashes); dropping
//                       it locks everyone out of the admin panel
//   admin_otp_requests  the console's own sign-in codes
//   app_releases        the release list and immediate/flexible update modes
//
// Everything else in the database is emptied, including collections added
// after this script was written: "everything but the keep list" is the rule,
// so a new user-linked collection cannot be skipped in silence. The dry run
// names every collection and its count before anything is touched.
//
// Empties the collections; does not drop them. A drop takes the indexes with
// it, and the unique index on `users.phone` is what makes OTP verify
// idempotent — without it a returning caller mints a second identity per
// sign-in.
//
// Must run from a machine Atlas allows — in practice the production VM, from
// the directory holding the API's .env and node_modules:
//
//   cd /srv/consultation/api
//   node ../scripts/wipe-users.mjs          # dry run — counts only
//   node ../scripts/wipe-users.mjs --yes    # actually delete
//
// There is no undo. The dry run is the default for that reason.
import fs from 'node:fs';
import { createRequire } from 'node:module';

// Resolved from the working directory: `scripts/` has no node_modules.
const { MongoClient } = createRequire(`${process.cwd()}/`)('mongodb');

const KEEP = ['admin_users', 'admin_otp_requests', 'app_releases'];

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
  const present = (await db.listCollections({ type: 'collection' }).toArray())
    .map((c) => c.name)
    .filter((name) => !name.startsWith('system.'))
    .sort();

  console.log(`database: ${db.databaseName}`);
  console.log(confirmed ? 'mode:     DELETE\n' : 'mode:     dry run (pass --yes to delete)\n');

  const wipe = present.filter((name) => !KEEP.includes(name));

  let total = 0;
  for (const name of wipe) {
    const collection = db.collection(name);
    const before = await collection.countDocuments();

    if (!confirmed) {
      console.log(`  ${name.padEnd(28)} ${before} would be deleted`);
      total += before;
      continue;
    }

    // deleteMany, not drop: see the note on indexes at the top.
    const { deletedCount } = await collection.deleteMany({});
    const after = await collection.countDocuments();
    console.log(`  ${name.padEnd(28)} ${deletedCount} deleted, ${after} remaining`);
    total += deletedCount;
  }

  console.log('\nkept:');
  for (const name of KEEP) {
    const count = present.includes(name) ? await db.collection(name).countDocuments() : 0;
    console.log(`  ${name.padEnd(28)} ${count} untouched`);
  }

  console.log(
    confirmed
      ? `\nDone. ${total} documents deleted. The next phone to verify gets a fresh user.`
      : `\nDry run. ${total} documents would be deleted. Re-run with --yes to do it.`,
  );
} finally {
  await client.close();
}
