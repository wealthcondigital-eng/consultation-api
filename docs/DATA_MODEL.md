# Data model

One database: MongoDB Atlas, cluster `Cluster0`, database `consultation`. Two API
processes reach it during the migration — `api/` (NestJS, :4100) owns the review
queue and the administrator roster, `server/` (Express, :4000) still owns the
phone-OTP login flow. Nothing else holds application data, and no client holds a
database credential.

> **Note on the Postgres migrations.** Removing Supabase deleted
> `supabase/migrations/*.sql` along with it. Those files were a Postgres-specific
> encoding of the model below; the surviving source of truth is the Dart entities
> under `consultation_app/lib/features/*/domain/entities/`, which describe the same domain and are
> intact. The collections below were reconstructed from those entities and from
> the deleted schema, and are the **target** shape for the NestJS port — not a
> record of what Postgres held. Treat the entities as authoritative where the two
> disagree.

## Collections

### `users` — exists in both services

Identity only, in `server/src/models/user.js`. One document per person who has
ever verified a phone number.

| Field | Notes |
| --- | --- |
| `_id` | ObjectId. What every other collection keys against. |
| `phone` | E.164, unique. The unique index makes OTP verify idempotent. |
| `role` | `patient` \| `doctor` \| `null` |
| `lastLoginAt` | Last successful sign-in, not an open session. |

### `admin_users` — built (api/src/database/schemas/admin-user.schema.ts)

Deliberately **not** a flag on `users`. The apps sign in with a phone OTP; a
console that can approve someone to practise medicine signs in with an email, a
password and a second factor. Hanging `isAdmin` off the OTP user would put the
approval queue one credential away from anyone who can receive an SMS.

| Field | Notes |
| --- | --- |
| `email` | Unique, lower-cased. |
| `passwordHash` | Argon2id or bcrypt. |
| `totpSecret` | Required before production. |
| `fullName` | Shown on every decision it records. |
| `role` | `reviewer` \| `auditor` \| `owner` — see `AdminAccount`. |

### `patients` — built (api/src/database/schemas/patient.schema.ts)

From `PatientAccount`, `PatientDetails` and `PatientProfile`. The write payloads
are already defined by `PatientProfilePayload` and `PatientDetailsPayload`, whose
keys are snake_case and asserted by tests — keep them, or change both together.

| Field | Notes |
| --- | --- |
| `userId` | → `users._id`, unique. |
| `full_name`, `email`, `photo_url` | |
| `date_of_birth` | Calendar day only. |
| `reported_age`, `reported_age_at` | Onboarding asks an age, not a date. Stored with *when* it was reported so it can be aged forward rather than going stale. |
| `gender`, `blood_group` | Enum keys from `Gender` / `BloodGroup`. |
| `data_processing_consent_at`, `terms_accepted_at` | Timestamps, not booleans: the DPDP Act 2023 expects a record of *when* consent was given. Append-only — an edit form must never rewrite these. |
| `photo_storage_key` | The avatar's key in the document store, under `avatars/<userId>/`. A key, never a URL — the same rule `DoctorDocument.storageKey` follows. `photo_url` on the wire is derived from it. |
| `medical_history` | Embedded. `conditions`, `medications`, `allergies`, `surgeries`, `notes`, `updated_at`. The patient's own account of themselves, shown to the doctor as context at the start of a consultation — nothing a doctor writes lands in it. |
| `notification_preferences` | Embedded. `consultationReminders`, `chatMessages`, `promotions`, `emailUpdates`. Marketing defaults off; nobody opts into promotions by accident. |

The phone number is **not** stored here. It belongs to the verified session.

`medical_history` is replaced whole by `PUT /patients/me/medical-history`, not
merged: the form owns every list on it, and an entry the patient deleted has to
actually disappear. `updated_at` is stamped server-side — the summary line
quotes it, and a client-supplied modification time is not one to trust.

### `doctors` — built (api/src/database/schemas/doctor.schema.ts)

From `DoctorCredentials`, `DoctorApplication` and `DoctorReview`. The documents
array is embedded: it is a bounded set (four types), it loads in one read, and it
is always wanted alongside the profile.

```js
{
  userId,                       // → users._id, unique
  fullName, medicalDegree, registrationNumber, specialty,
  state, city, yearsOfExperience,
  verifiedFields: ['fullName', 'medicalDegree', …],   // DoctorCredentialField
  documents: [{
    _id, type,                  // degree | registration | id_proof | photo
    storageKey,                 // object key in the private bucket, never a URL
    fileName, sizeBytes, mimeType,
    source,                     // scan | gallery
    uploadedAt,
    review: { decision, note, reviewedBy, reviewedAt }   // pending|accepted|rejected
  }],
  verification: {
    status,                     // draft|under_review|changes_requested|approved|rejected
    submittedAt, reviewedAt, reviewedBy, rejectionReason
  },
  fees: { video, audio },       // whole rupees, null until the doctor chooses
  availability: {
    isOnline,
    days: ['monday', …],        // Weekday.name in the Flutter app
    slots: [{ startMinute, endMinute }],   // minutes since midnight
    updatedAt                   // when the hours were last confirmed
  }
}
```

Constraints the deleted Postgres schema enforced, which are now validators and
guards on the API:

- `yearsOfExperience` between 0 and 70.
- `registrationNumber` unique, sparse — unfinished drafts with no number must not
  collide with each other.
- A rejection cannot be saved without a reason (`rejection_needs_a_reason`).
- Only an administrator may move the `verification` fields. This was a Postgres
  trigger; it is now the admin guard on the review routes.
- `status` flips to `approved` only when every required document is `accepted`.
  Implemented once as `approvalBlockers()` in the console, and the API must run
  its own copy — a disabled button is not an authorisation check.

Indexes: `{ 'verification.status': 1, 'verification.submittedAt': 1 }` for the
queue, `{ userId: 1 }` unique, `{ registrationNumber: 1 }` unique sparse.

### `doctor_bank_accounts` — built (GET/PUT `/doctors/me/bank-account`)

Its own collection, not embedded. The account number must not come back with an
ordinary read of the doctor's profile, and administrators can read that profile.
`DoctorReview` excludes payout details for the same reason: approving credentials
is no reason to see where someone's money goes.

Fields: `doctorId`, `bankName`, `accountHolderName`, `accountNumber`,
`routingCode`, `upiId?`.

The read comes back **masked** — `accountNumberMasked: '•••• 6789'`, and the
whole number is never sent to a client again. A screenshot of a settings screen
should not carry a payout destination, and the doctor already knows their own;
changing it means entering the whole number, which is also the right amount of
friction for deciding where money goes. `PUT`, not `PATCH`: merging half a new
account over half an old one is how a payment reaches a stranger.

No admin route reads this collection, and `AdminModule` deliberately registers
no model for it — the guarantee is the absence of a route, not a filter on one.

### `doctor_fees`, `doctor_availability` — built, but **embedded in `doctors`**

Planned as two collections, shipped as the `fees` and `availability` fields
above. The reasoning that put `documents` inside the profile applies to both and
more strongly: each is exactly one per doctor, each is a handful of fields, and
neither is ever read without the profile it belongs to. Two collections would
have bought two more reads and two more places for a doctor id to go stale, and
bought nothing back — there is no query that wants a fee without its doctor.

Split them out only if a schedule ever grows per-date exceptions, which is an
unbounded set and does not belong inside a document.

Rules the API enforces on a save (`DoctorsService.saveAvailability`):

- `endMinute > startMinute` — a window has to run forwards.
- No two windows overlap. Checked after sorting by start, so it is one pass.
- `isOnline: true` needs at least one day and one window. A doctor who is
  bookable with no hours is a patient tapping into nothing. Saving a schedule
  while *offline* stays legal, which is what lets a doctor build one up.

The app replaces the whole schedule (`PUT`), so a window the doctor removed
actually disappears rather than being merged back in.

### `consultations` — built (api/src/database/schemas/consultation.schema.ts)

One instant consultation, from a patient asking for a doctor to the call ending.
**This is the record that puts two people in the same WebRTC room.** Both apps
hard-coded `channelId: 'consult-room-1'` before it existed, which meant every
call in the world shared one room.

```js
{
  patientUserId, patientName, isAnonymous,   // name snapshotted at request time
  doctorId, doctorUserId,                    // null until one is attached
  requestedDoctorId,                         // binding, when a name was tapped
  mode,                                      // video | audio
  status,                                    // see below
  channelId,                                 // minted here, unique, never reused
  speciality, fee,                           // fee snapshotted on acceptance
  requestedAt, ringingAt, acceptedAt, startedAt, endedAt, endedBy,
  declinedBy: [doctorId],                    // who has already passed
  rating, feedback
}
```

`searching → ringing → accepted → in_progress → completed`, with `cancelled`
(the patient withdrew) and `expired` (nobody took it) as the two ways it ends
without a call. `cancelled` and `expired` are deliberately distinct: one is the
patient's decision and the other is ours.

Two fields are computed per reader rather than stored, and they are what make the
call connect:

- **`peerId`** — `patient-<id>` or `doctor-<id>`. The signalling store tells an
  offer from its own echo by comparing senders, so the two peers must never send
  the same value. Both sides used to send the doctor's id.
- **`isCaller`** — true for the patient. Exactly one side offers. It used to be
  decided by each device asking "has anyone offered yet?", which is a race both
  could win.

**Matching runs on reads, not on a scheduler.** Both apps poll while anything is
live, so `GET /consultations/:id` is where a searching request retries the match
and where a ring that timed out is swept. Candidates are approved, online, seen
within 90 seconds, not busy, and have not already declined *this* request; the
least busy today wins. A ring lasts 30s before moving on, and a search gives up
after 3 minutes.

Presence is `availability.isOnline` **and** `availability.lastSeenAt` within 90
seconds, refreshed by the doctor's incoming-call poll. A flag alone is a promise
nobody keeps: a doctor who force-quits stays online forever and matching keeps
ringing a phone that is not listening.

Indexes: `{ doctorUserId, status }` for the doctor's poll — the hottest query in
the app — plus `{ patientUserId, requestedAt }`, `{ doctorId, requestedAt }` and
`{ status, requestedAt }`.

### `verification_events` — built (api/src/database/schemas/verification-event.schema.ts)

Append-only. Never updated, never deleted.

| Field | Notes |
| --- | --- |
| `doctorId`, `doctorName` | |
| `action` | `submitted` \| `document_accepted` \| `document_rejected` \| `changes_requested` \| `approved` \| `rejected` \| `reopened` |
| `at`, `actorName` | `actorName` is null for `submitted` — the doctor did that. |
| `documentType?`, `note?` | |

This is medical credentialing. You will be asked who approved a given doctor,
when, and on the strength of which documents. A mutable `reviewedBy` field on the
doctor record answers only the most recent third of that question.

## Document storage

Certificates and ID scans go to a **private** S3 bucket (or GCS equivalent), and
the record stores the object key only. They are read through short-lived
presigned URLs, minted per view and never persisted into rendered markup — the
same lifetime the old `createSignedUrl` call had, for the same reason: a copied
URL should not outlive the review.

Do not put these files in MongoDB. GridFS only if something makes a bucket
impossible.

## What is served today

The app-facing routes live in `api/src/patients` and `api/src/doctors`, behind
`AppJwtGuard` — the app's own session secret, not the admin one, so neither
token opens the other's routes. `JWT_SECRET` must therefore be identical in
`api/.env` and `server/.env`.

| Route | Status |
| --- | --- |
| `POST/GET/PATCH /patients/me`, `GET /patients/me/exists` | built |
| `GET /patients/me/dashboard` | built — the patient's home screen in one read |
| `GET /patients/me/appointments?filter=&limit=` | built — `all|upcoming|past` |
| `GET/PUT /patients/me/medical-history` | built — replaced whole, see `patients` above |
| `GET/PATCH /patients/me/settings` | built — notification preferences |
| `POST/GET/DELETE /patients/me/photo` | built — GridFS under `avatars/`, served behind the token |
| `POST/GET /doctors/me/application`, `GET /doctors/applications/:id` | built |
| `POST /doctors/me/certificate` | built — GridFS until the private bucket exists |
| `GET /doctors/me/practice-setup`, `PATCH /doctors/me/fee` | built — **two** fees, either settable alone |
| `GET/PUT /doctors/me/availability` | built |
| `GET /doctors/me/profile`, `GET /doctors/me/dashboard` | built |
| `PATCH /doctors/me/profile` | built — the editable fields only, see below |
| `POST/GET/DELETE /doctors/me/photo` | built — GridFS under `avatars/` |
| `GET /doctors/me/patients`, `GET /doctors/me/patients/:id` | built — anonymous consultations excluded |
| `GET /doctors/me/appointments?filter=&limit=` | built — the doctor's own history |
| `GET /doctors/me/earnings?period=` | built — `today|week|month|all`, **gross only** |
| `GET/PUT /doctors/me/bank-account` | built — read back masked |
| `GET /doctors/me/documents` | built — each review decision and its note, no file links |
| `GET/PATCH /doctors/me/settings` | built — `newConsultations` is read by the matcher |
| `PATCH /doctors/me/presence` | built — the online dial, and the presence write |
| `GET /doctors`, `GET /doctors/:id` | built — approved doctors only, for patients |
| `POST /consultations/instant`, `GET /consultations/:id` | built |
| `GET /consultations/incoming`, `.../accept`, `.../decline` | built — the doctor's side |
| `.../cancel`, `.../join`, `.../end`, `.../rate` | built |

Until the certificate route exists, a doctor registers by filling the form in by
hand — the path the app already offers when no file is attached. Attaching one
fails at the upload, before the application is ever posted.

Four rules the profile and dashboard routes hold to, written down because each
one is a decision somebody will otherwise undo by accident:

- **A consultation has two prices, and either can be set on its own.**
  `PATCH /doctors/me/fee` takes `videoFee` and `audioFee`, both optional and at
  least one required; an absent field means "leave it alone" and `null` is
  refused. It used to require `videoFee` and the app wrote the same amount to
  both, so a voice call cost what a video call did — which is not how anybody
  prices them. The floor is ₹1, not ₹0: a free consultation would go through a
  payment flow that has no zero case.

- **`PATCH /doctors/me/profile` cannot touch the registration number, the
  medical degree or the specialty.** Those were read off a certificate a
  reviewer accepted, and letting an approved doctor rewrite them afterwards
  would make the approval meaningless — the platform approved a named person
  holding a named qualification, not a row that can later say something else.
  They change by re-filing, which puts the record back through review.
  `UpdateDoctorProfileDto` is where the list lives.
- **`GET /doctors/me/earnings` reports gross and has no `net`.** No platform
  commission is configured anywhere in this project, and a percentage invented
  in a service is a number a doctor plans against and is then paid less than.
  When finance sets a rate it belongs in `configuration.ts` beside the SMS and
  TURN credentials, and a `net` field lands with it. The app's card says
  "before the platform's share" for the same reason.
- **`GET /doctors/me/patients` excludes anonymous consultations.** Grouping
  them by the account behind the alias would tell the doctor that two aliases
  are one patient, which is the single thing an anonymous consultation promises
  not to say. They stay on the appointment list individually, under the alias,
  which is what the patient agreed to. `DoctorAppointmentJson.patientId` is
  null for the same reason.
- **`availability.isOnline` has one rule, not one per route.** Both
  `PATCH /doctors/me/presence` and `PUT /doctors/me/availability` write that
  flag, and only the first checked that the doctor was approved — so the
  availability screen could set an unapproved doctor online mid-review. It
  also failed to stamp `lastSeenAt`, which the matcher requires, so a doctor
  who went online from that screen was online *and skipped*: a dial reading
  Online while nothing ever rings. Both routes now refuse an unapproved doctor
  and both stamp the heartbeat. Going online is a promise to answer now, so it
  is recorded as evidence of the app being there rather than as a flag that
  outlives it.
- **A photo is a path on this API, never a link into the store.** Both avatar
  routes are behind `AppJwtGuard` and answer `no-store`; a URL that anyone could
  open either expires and breaks, or does not expire and is a permanent leak of
  medical-account data. The Flutter client fetches them through `RemoteAvatar`,
  which attaches the bearer token — a bare `Image.network` sends no headers and
  would get a 401. A patient's photo is served only to that patient: there is no
  route shaped to ask for somebody else's, so a doctor's patient roster renders
  initials.

## API contracts

Written down in the client code rather than in a wiki, so the NestJS port has
something concrete to satisfy:

| Area | File |
| --- | --- |
| Review queue, documents, audit | `consultation_admin/src/features/doctor-review/data/datasources/api-review-data-source.ts` |
| Admin sign-in | `consultation_admin/src/features/admin-auth/data/datasources/api-admin-auth-data-source.ts` |
| Doctor registration, fees, availability | `consultation_app/lib/features/doctor_onboarding/data/datasources/api_doctor_onboarding_remote_data_source.dart` |
| Patient profile, medical record, settings, photo | `consultation_app/lib/features/profile/data/datasources/api_profile_remote_data_source.dart` |
| Doctor's practice — profile edits, patients, earnings, payouts, documents, settings | `consultation_app/lib/features/doctor_practice/data/datasources/doctor_practice_remote_data_source.dart` |
| Appointment lists, both roles | `consultation_app/lib/features/appointments/data/datasources/appointment_remote_data_source.dart` |
| Patient and doctor dashboards | `consultation_app/lib/features/home/data/datasources/api_home_remote_data_source.dart` |
| Admin queue (phone) | `consultation_app/lib/features/admin/data/datasources/api_admin_remote_data_source.dart` |

One wart to settle during the port: the patient write payloads are snake_case
(`full_name`, `blood_group`) because that is what the existing payload builders
produce and what their tests assert. Everything else on the API is camelCase.
Normalise it in one commit, tests included, rather than per endpoint.

One more thing the validation layer settles, since it produced a wrong answer
for months: `class-validator` reports **every** constraint a field failed, and
`firstValidationMessage` used to take whichever key came first in the object.
A string where a number belongs fails `isInt`, `min` *and* `max` — a string
compares false against both bounds — so `{ videoFee: '700' }` was answered
"That fee is higher than the platform allows." The ranking now puts presence
and type ahead of range, because those explain the others.

The wart has one boundary worth knowing: only the `/patients/me` **account**
routes are snake_case. The medical record and the settings routes added since
are camelCase like the rest of the API, except `medical_history.updated_at`,
which stays snake_case because it is a field of the account shape.

### Signalling — in memory (api/src/consultations/signalling.service.ts)

Not a collection, deliberately. A call's SDP and ICE matter for the twenty
seconds either side of connecting and are worthless afterwards, so they are held
in the API process rather than written to Mongo.

| Route | |
| --- | --- |
| `POST /consultations/:id/signal` | `{ kind: offer\|answer\|candidate, sdp?, candidate? }` |
| `GET /consultations/:id/signal?after=<n>` | the peer's half, plus the consultation |
| `GET /consultations/ice-servers` | STUN, and TURN when configured |

Three things this fixed over the Express `/call/*` routes it replaces:

- **The party comes from the token.** The app used to send a `sender` string,
  both sides sent the doctor's id, and each filtered the other's offer out as its
  own echo. A party that cannot name itself cannot get this wrong.
- **Only the two people in the consultation can reach the channel.** The old
  routes were unauthenticated and addressed by channel name.
- **Candidates are incremental.** `after` is a cursor; the old endpoint re-sent
  every candidate on every poll for the length of the call.

**Consequence, written down rather than hidden: the API must run as a single
process.** Two workers would each hold half of a negotiation and no call would
connect. pm2 runs it in fork mode with one instance for this reason. Scaling
means moving this to Redis, not adding a worker.
