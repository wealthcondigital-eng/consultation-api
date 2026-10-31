// One-off: rename an administrator, and nothing else.
//
// Targeted on purpose. `npm run seed` would also set this field, but it writes
// seven demo doctors alongside it — fine against a scratch database, not
// against the live one. This touches exactly one field on one document.
//
// Must run from a machine Atlas allows. Only the production VM is on the
// access list, so in practice that means on the server, from the directory
// holding that service's .env and node_modules:
//
//   node rename-admin.mjs "admin"                       # defaults to admin@teleconsult.local
//   node rename-admin.mjs "admin" other@admin.example   # or name the account
//
// Note the name is only a *label*. It is not a credential and changing it
// grants and revokes nothing.
import fs from 'node:fs';
import { MongoClient } from 'mongodb';

const NEW_NAME = process.argv[2] ?? 'admin';

const env = fs.readFileSync('.env', 'utf8');
const read = (key) => env.match(new RegExp(`^${key}=(.+)$`, 'm'))?.[1].trim();

const uri = read('MONGODB_URI');
if (!uri) throw new Error('MONGODB_URI not found in ./.env — run this from the api directory.');

const email = (process.argv[3] ?? read('ADMIN_EMAIL') ?? 'admin@teleconsult.local')
  .toLowerCase();

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
await client.connect();

try {
  const admins = client.db().collection('admin_users');
  const before = await admins.findOne({ email });

  if (!before) {
    // Deliberately not an upsert. Creating an administrator needs a password
    // hash and a role, and a half-made one that cannot sign in but does
    // occupy the email is worse than a clear refusal.
    console.error(`No administrator with email ${email}. Nothing changed.`);
    console.error(
      'Accounts present: ' +
        (await admins.find({}).project({ email: 1, _id: 0 }).toArray())
          .map((a) => a.email)
          .join(', '),
    );
    process.exitCode = 1;
  } else if (before.fullName === NEW_NAME) {
    console.log(`${email} is already named "${NEW_NAME}". Nothing to do.`);
  } else {
    await admins.updateOne({ _id: before._id }, { $set: { fullName: NEW_NAME } });
    console.log(`${email}: "${before.fullName}" -> "${NEW_NAME}"`);
    console.log(
      '\nTwo things this does NOT do, both on purpose:\n' +
        '  * Existing console sessions keep the old name. It is copied into the\n' +
        '    signed session cookie at sign-in, so sign out and back in to see it.\n' +
        '  * Past decisions keep the old name. `reviewedByName` is written onto\n' +
        '    doctors and verification events at the moment of the decision, and an\n' +
        '    audit trail that rewrites who did something historically is not one.',
    );
  }
} finally {
  await client.close();
}
