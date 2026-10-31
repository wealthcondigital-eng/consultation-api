/**
 * Makes one phone number a doctor who can take instant consultations.
 *
 *   node scripts/ready-doctor.mjs +919876543210 "Amit Verma" Cardiologist 500
 *
 * Run from `api/`, or with MONGODB_URI in the environment.
 *
 * Why this exists: a doctor is only offered a call when their registration is
 * **approved**, and approval is a decision an administrator makes in the
 * console — deliberately, because it is the check that a real person's
 * credentials were read by another real person. That is the right rule and it
 * is not being relaxed here. But a two-phone test needs an approved doctor
 * before there is an administrator to ask, so this does the same writes the
 * console would, from the operator's shell, where it is auditable and cannot be
 * reached from the internet.
 *
 * There is deliberately **no API route** that does this. An endpoint that
 * approves a doctor without a reviewer is the one thing this whole review queue
 * exists to prevent, and "it's only for testing" is not a property the
 * production build can check.
 *
 * Idempotent. Run it again to change the fee or the speciality.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

/// `mongoose` is resolved from wherever this is **run**, not from where it
/// lives. An `.mjs` outside `api/` resolves its imports relative to its own
/// folder, and `scripts/` has no `node_modules` — so a plain
/// `import mongoose from 'mongoose'` fails with ERR_MODULE_NOT_FOUND even
/// though the dependency is installed one directory over. Run this from `api/`.
const require = createRequire(join(process.cwd(), 'node_modules', 'index.cjs'));

let mongoose;
try {
  mongoose = require('mongoose');
} catch {
  console.error(
    'Could not load mongoose. Run this from the api/ directory:\n' +
      '  cd api && node ../scripts/ready-doctor.mjs <phone> …',
  );
  process.exit(1);
}

const [rawPhone, rawName, rawSpecialty, rawFee] = process.argv.slice(2);

if (!rawPhone) {
  console.error(
    'usage: node scripts/ready-doctor.mjs <phone> [name] [specialty] [fee]',
  );
  process.exit(1);
}

/** E.164, the way the users collection stores it. */
function toE164(value) {
  const digits = String(value).replace(/[^\d]/g, '');
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length > 10) return `+${digits}`;

  console.error(`"${value}" does not look like a phone number.`);
  process.exit(1);
}

/** MONGODB_URI from the environment, or out of api/.env. */
function mongoUri() {
  if (process.env.MONGODB_URI) return process.env.MONGODB_URI;

  for (const candidate of ['.env', 'api/.env', '../api/.env']) {
    try {
      const line = readFileSync(resolve(candidate), 'utf8')
        .split('\n')
        .find((entry) => entry.trim().startsWith('MONGODB_URI='));

      if (line) return line.slice(line.indexOf('=') + 1).trim();
    } catch {
      // Next candidate.
    }
  }

  console.error('MONGODB_URI is not set and no api/.env was found.');
  process.exit(1);
}

const phone = toE164(rawPhone);
const fullName = rawName || 'Test Doctor';
const specialty = rawSpecialty || 'General Physician';
const fee = Number(rawFee) || 500;

await mongoose.connect(mongoUri());

const db = mongoose.connection.db;
const users = db.collection('users');
const doctors = db.collection('doctors');

// The account, as the OTP login would have created it. Upserted so this works
// before the doctor has ever signed in, as well as after.
await users.updateOne(
  { phone },
  {
    $set: { role: 'doctor' },
    $setOnInsert: { phone, createdAt: new Date(), updatedAt: new Date() },
  },
  { upsert: true },
);

const user = await users.findOne({ phone });

const now = new Date();

await doctors.updateOne(
  { userId: user._id },
  {
    $set: {
      fullName,
      phone,
      specialty,
      medicalDegree: 'MBBS',
      state: 'Maharashtra',
      city: 'Mumbai',
      yearsOfExperience: 8,
      // What the console writes on an approval. The registration number is
      // uniquely indexed, so it is derived from the account rather than fixed —
      // two test doctors must not collide on it.
      registrationNumber: `TEST-${String(user._id).slice(-8).toUpperCase()}`,
      'verification.status': 'approved',
      'verification.submittedAt': now,
      'verification.reviewedAt': now,
      'verification.reviewedByName': 'ready-doctor.mjs',
      'verification.rejectionReason': null,
      // A fee has to exist or the consultation is priced at nothing.
      'fees.video': fee,
      'fees.audio': fee,
      // Offline on purpose. Going online is the doctor's own act, on their
      // phone, and it is also what proves their app is running — a record that
      // starts online would have matching ring a phone nobody is holding.
      'availability.isOnline': false,
      'availability.lastSeenAt': null,
      'availability.days': [
        'monday',
        'tuesday',
        'wednesday',
        'thursday',
        'friday',
      ],
      'availability.slots': [{ startMinute: 540, endMinute: 1080 }],
      updatedAt: now,
    },
    $setOnInsert: {
      userId: user._id,
      documents: [],
      verifiedFields: [],
      rating: { average: 0, count: 0 },
      createdAt: now,
    },
  },
  { upsert: true },
);

const doctor = await doctors.findOne({ userId: user._id });

console.log(`
  ${fullName} is ready to take consultations.

  phone        ${phone}
  doctor id    ${doctor._id}
  specialty    ${specialty}
  fee          ₹${fee}
  status       ${doctor.verification.status}

  Next: sign in on the doctor's phone with ${phone}, then tap the presence dial
  on the home screen to go Online. They appear in the patient's list and can be
  rung the moment the dial is on — going online is what the app does, not this.
`);

await mongoose.disconnect();
