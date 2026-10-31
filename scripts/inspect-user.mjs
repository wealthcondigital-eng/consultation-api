// One-off: read the identity, doctor and patient records for one phone/userId.
// Read-only. Run from `api/` so it picks up that service's .env.
import fs from 'node:fs';
import { MongoClient, ObjectId } from 'mongodb';

const USER_ID = process.argv[2] ?? '6a99be69809a34b90ae34b1d';
const PHONE = process.argv[3] ?? '+919892860078';

const env = fs.readFileSync('.env', 'utf8');
const uri = env.match(/^MONGODB_URI=(.+)$/m)[1].trim();

const client = new MongoClient(uri);
await client.connect();
const db = client.db();
console.log('db:', db.databaseName);
console.log(
  'collections:',
  (await db.listCollections().toArray()).map((c) => c.name).join(', '),
);

const oid = ObjectId.isValid(USER_ID) ? new ObjectId(USER_ID) : null;
const show = async (label, promise) =>
  console.log(`\n-- ${label} --\n` + JSON.stringify(await promise, null, 2));

await show('user by _id', db.collection('users').findOne({ _id: oid }));
await show('user by phone', db.collection('users').findOne({ phone: PHONE }));
await show('doctor', db.collection('doctors').findOne({ userId: oid }));
await show('patient', db.collection('patients').findOne({ userId: oid }));

await client.close();
