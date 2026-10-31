#!/usr/bin/env node
/**
 * Sends one test notification to a registered handset, exactly as the
 * appointment reminders do.
 *
 * What this is for: push has one failure mode, silence, and three places it can
 * come from — no credential on the server, no device token in the database, or
 * a token that has gone stale. All three look identical from a phone that did
 * not buzz. This says which one it is, in about four seconds.
 *
 *   cd api && node ../scripts/test-push.mjs            # list devices, send to all
 *   cd api && node ../scripts/test-push.mjs --dry-run  # look, don't send
 *   cd api && node ../scripts/test-push.mjs --token=<fcm token>
 *   cd api && node ../scripts/test-push.mjs --doctor="Noren Joseph"
 *   cd api && node ../scripts/test-push.mjs --user=<mongo user id>
 *   cd api && node ../scripts/test-push.mjs --kind=call
 *
 * Run it from `api/`, which is where the .env and node_modules it needs live.
 *
 * It sends the real thing, to real handsets. The devices it finds belong to
 * whoever last signed in on them — check the list it prints before you let it
 * send to everybody.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

// Resolved from the working directory, not from this file. The script lives in
// `scripts/` and the packages live in `api/node_modules`, so a bare
// `import 'mongoose'` looks beside the script, finds nothing and dies — which
// is why this has to be run from `api/`.
const require = createRequire(path.join(process.cwd(), 'noop.cjs'));

let mongoose;
let cert;
let initializeApp;
let getMessaging;

try {
  mongoose = require('mongoose');
  ({ cert, initializeApp } = require('firebase-admin/app'));
  ({ getMessaging } = require('firebase-admin/messaging'));
} catch {
  console.error(
    'Could not load mongoose / firebase-admin.\n\n' +
      'Run this from the api directory, which is where they are installed:\n' +
      '  cd api && node ../scripts/test-push.mjs',
  );
  process.exit(1);
}

const args = process.argv.slice(2);
const flag = (name) =>
  args.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const has = (name) => args.includes(`--${name}`);

const dryRun = has('dry-run');
const kind = flag('kind') ?? 'reminder';
const onlyToken = flag('token');
const onlyDoctor = flag('doctor');
const onlyUser = flag('user');

// --- The credential ---------------------------------------------------------
// Read the same way the API reads it, so "works here, silent in production" is
// never the answer: if this finds a key and the server does not, the difference
// is the server's .env and nothing subtler.
const env = fs.existsSync('.env') ? fs.readFileSync('.env', 'utf8') : '';
const envValue = (name) => env.match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1]?.trim();

const credentialPath = process.env.FIREBASE_SERVICE_ACCOUNT ?? envValue('FIREBASE_SERVICE_ACCOUNT');

if (!credentialPath) {
  console.error(
    'FIREBASE_SERVICE_ACCOUNT is not set in api/.env.\n' +
      '\n' +
      'This is the whole bug, not a problem with this script: the API reads the\n' +
      'same variable, finds nothing, and every push it tries to send returns\n' +
      'early. No ringing handset, no booking confirmation, no reminders.\n' +
      '\n' +
      'Point it at the service-account JSON for the project the app is built\n' +
      'against, then restart the API. See DEPLOYMENT.md.',
  );
  process.exit(1);
}

const json = credentialPath.startsWith('{')
  ? credentialPath
  : fs.readFileSync(path.resolve(credentialPath), 'utf8');

const key = JSON.parse(json);

const app = initializeApp({
  credential: cert({
    projectId: key.project_id,
    clientEmail: key.client_email,
    // Escaped newlines survive a trip through an .env file; real ones do not.
    privateKey: key.private_key.replace(/\\n/g, '\n'),
  }),
});

console.log(`credential  ${key.project_id} (${key.client_email})`);
console.log(
  '            the app must be built against this same project — check\n' +
    "            projectId in the Flutter app's lib/firebase_options.dart.\n",
);

// --- The devices ------------------------------------------------------------
const uri = process.env.MONGODB_URI ?? envValue('MONGODB_URI');
if (!uri) {
  console.error('MONGODB_URI is not set in api/.env.');
  process.exit(1);
}

await mongoose.connect(uri, { serverSelectionTimeoutMS: 15_000 });

// --doctor="Noren Joseph" targets one clinician by name rather than by the
// Mongo id nobody has to hand. Matched loosely and case-insensitively, because
// the stored name carries a "Dr." prefix that nobody types.
let userFilter = null;

if (onlyDoctor) {
  const doctors = await mongoose.connection.db
    .collection('doctors')
    .find({ fullName: { $regex: onlyDoctor, $options: 'i' } })
    .project({ fullName: 1, userId: 1 })
    .toArray();

  if (doctors.length === 0) {
    console.error(`No doctor matching "${onlyDoctor}".`);
    await mongoose.disconnect();
    process.exit(1);
  }

  for (const d of doctors) console.log(`doctor      ${d.fullName} (user ${d.userId})`);
  userFilter = { $in: doctors.map((d) => d.userId) };
}

if (onlyUser) userFilter = new mongoose.Types.ObjectId(onlyUser);

const query = onlyToken
  ? { token: onlyToken }
  : userFilter
    ? { userId: userFilter }
    : {};

const rows = await mongoose.connection.db
  .collection('device_tokens')
  .find(query)
  .toArray();

await mongoose.disconnect();

if (rows.length === 0) {
  // Being specific here matters. "No devices" against a named person reads as
  // a bug in the lookup; it is not, and the thing to do about it is on a phone
  // rather than on the server.
  if (onlyDoctor || onlyUser) {
    console.error(
      'That person has no device registered, so there is no address to send to.\n' +
        '\n' +
        'An FCM token can only be minted by the handset itself — nothing\n' +
        'server-side can manufacture one, and no amount of redeploying will\n' +
        'create it. They need to open a build of the app containing the\n' +
        'registration fix while signed in. One launch is enough: the token is\n' +
        'filed on startup and again on every resume.',
    );
    process.exit(1);
  }

  console.error(
    'No device tokens registered.\n' +
      '\n' +
      'The server has nothing to send to. A handset files its token by calling\n' +
      'POST /devices, which the app does on sign-in and on every launch with a\n' +
      'restored session. If this is empty, either nobody has opened a build with\n' +
      'that code in it, or notification permission was refused on the device.',
  );
  process.exit(1);
}

console.log(`devices     ${rows.length} registered\n`);
for (const row of rows) {
  const age = Math.round((Date.now() - new Date(row.lastSeenAt).getTime()) / 3_600_000);
  console.log(
    `  user ${row.userId}  ${String(row.platform).padEnd(7)}  ` +
      `${String(row.token).slice(0, 16)}…  last seen ${age}h ago`,
  );
}
console.log();

if (dryRun) {
  console.log('--dry-run: nothing sent.');
  process.exit(0);
}

// --- The message ------------------------------------------------------------
const tokens = rows.map((row) => row.token);

const title = 'Consultation in 15 minutes';
const body = 'Dr Amit Verma · Find somewhere quiet and keep any reports to hand.';

// An appointment reminder: `notification` + `data`, so a killed app still shows
// it. A call is data-only, because it has to wake the app's own code to draw a
// full-screen ring — which is why `--kind=call` is a genuinely different test
// and worth running separately.
const message =
  kind === 'call'
    ? {
        tokens,
        data: {
          type: 'incoming_call',
          consultationId: 'test-call',
          channelId: 'consult-test',
          mode: 'video',
          callerName: 'Test patient',
          concern: 'Checking that the handset rings.',
          ringSeconds: '30',
        },
        android: { priority: 'high', ttl: 30_000 },
        apns: {
          headers: { 'apns-priority': '10', 'apns-push-type': 'background' },
          payload: { aps: { 'content-available': 1 } },
        },
      }
    : {
        tokens,
        notification: { title, body },
        data: {
          type: 'appointment',
          kind: 'consultation_reminder',
          consultationId: 'test-push',
          title,
          body,
          startsAt: '',
          notificationId: '',
        },
        android: {
          priority: 'high',
          notification: {
            channelId: 'appointments',
            sound: 'default',
            icon: 'ic_stat_notification',
            color: '#1B7B80',
            tag: 'appointment-test-push',
          },
        },
        apns: {
          headers: { 'apns-priority': '10', 'apns-push-type': 'alert' },
          payload: { aps: { sound: 'default', 'interruption-level': 'time-sensitive' } },
        },
      };

const response = await getMessaging(app).sendEachForMulticast(message);

console.log(`sent        ${response.successCount} ok, ${response.failureCount} failed\n`);

response.responses.forEach((result, index) => {
  const token = `${String(tokens[index]).slice(0, 16)}…`;

  if (result.success) {
    console.log(`  ok    ${token}  ${result.messageId}`);
    return;
  }

  const code = result.error?.code ?? 'unknown';
  console.log(`  FAIL  ${token}  ${code}`);

  // The two that actually come up, spelled out — both are easy to stare at for
  // half an hour without the message telling you what to change.
  if (code === 'messaging/mismatched-credential') {
    console.log(
      '        The key and the app are different Firebase projects. The token\n' +
        '        was minted by the app; this credential cannot send to it.',
    );
  }
  if (code === 'messaging/registration-token-not-registered') {
    console.log(
      '        Dead token — app uninstalled, or FCM rotated it and the handset\n' +
        '        has not re-registered since. The API prunes these on its own.',
    );
  }
});

console.log(
  '\n"ok" means Firebase accepted it, not that a phone drew it. If the handset\n' +
    'stays silent after an ok, the remaining suspects are notification\n' +
    'permission, a battery optimiser holding the app, or the app being built\n' +
    'against a different Firebase project than this key.',
);
