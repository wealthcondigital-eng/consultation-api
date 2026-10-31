# NestJS API

MongoDB Atlas via Mongoose. Serves the admin console in `../consultation_admin`; will take
over the phone-OTP flow from `../server`.

Runs on **:4100** so it can sit alongside the Express service on :4000 during the
migration. Both talk to the same Atlas database.

## Running it

```bash
npm install
cp .env.example .env          # set MONGODB_URI and ADMIN_JWT_SECRET
npm run build && npm run seed # creates the admin + demo applications
npm start                     # or: npm run dev
```

Check it came up:

```bash
curl localhost:4100/health
# {"ok":true,"database":{"name":"consultation","state":"connected"}}
```

`npm run seed` is idempotent — every write is keyed on something stable (the
admin's email, a doctor's phone), so re-running updates rather than duplicating.
It creates one administrator and seven applications covering every state the
console needs to render: nothing reviewed, part-reviewed, all-accepted-and-ready,
a missing document, returned for changes, approved, rejected.

Default login (override with `ADMIN_EMAIL` / `ADMIN_PASSWORD`):

| | |
| --- | --- |
| Email | `admin@teleconsult.local` |
| Password | `review-me-1234` |

## Endpoints

All under `/admin`, all behind `AdminJwtGuard`.

| Method | Path | |
| --- | --- | --- |
| POST | `/admin/auth/login` | the only unguarded route |
| GET | `/admin/me` | |
| GET | `/admin/doctors` | `?status=` — defaults to the open queue |
| GET | `/admin/doctors/summary` | overview counts, aggregated in Mongo |
| GET | `/admin/doctors/:doctorId` | |
| POST | `/admin/doctors/:doctorId/documents/:documentId/decision` | accept/reject one file |
| POST | `/admin/doctors/:doctorId/approve` | |
| POST | `/admin/doctors/:doctorId/reject` | |
| POST | `/admin/doctors/:doctorId/request-changes` | |
| GET | `/admin/doctors/:doctorId/documents/:documentId/url` | short-lived document link |
| GET | `/admin/events` | audit trail, `?doctorId=` to narrow |
| POST | `/admin/certificate-url` | what the Flutter admin screen calls |

Every mutation answers with the whole `{ doctor }` — the console re-renders from
the response, so a partial reply would leave it showing stale state.

## Decisions worth knowing

**The approval rule is enforced here, not only in the UI.** `approvalBlockers()`
in `src/admin/review/approval-blockers.ts` is a port of the console's copy, and
`approve` returns **409** if it finds anything. The console disables its button
using its own copy; that is a courtesy to the reviewer, and this is the check.
Both must change together.

**Admin tokens are not app tokens.** `ADMIN_JWT_SECRET` is separate from the
Express service's `JWT_SECRET`, *and* admin tokens carry `aud: admin-console`
which the guard verifies. A patient's session token presented to an admin route
gets 401 — there is a test for this in the notes below. The guard also re-reads
the administrator on every request, so deactivating an account takes effect at
once rather than when its token happens to expire.

**The audit trail only grows.** `ReviewService` has no method that updates or
deletes a `verification_events` document. You will be asked who approved a given
doctor, when, and on the strength of which documents; a mutable `reviewedBy`
field answers only the most recent third of that.

**Two Postgres constraints became code.** A rejection cannot be saved without a
reason (a `pre('validate')` hook, so no code path can write one), and the unique
index on `registrationNumber` is *partial* so the many drafts with a null number
do not collide.

**No CORS, deliberately.** Nothing that calls this API is a browser: the Flutter
app is native, and the console calls it from server actions. Opening CORS would
only widen what a browser could be tricked into doing with a stolen token.

**`doctor_bank_accounts` is not registered in `AdminModule`.** No admin route
should be able to read payout details, and the cheapest way to guarantee that is
to give the module no way to.

## Not done yet

- **Document storage.** `DOCUMENTS_BUCKET` is unset, so `DocumentUrlService`
  returns a placeholder and says so in the log. The S3 presign call is sketched
  in a comment but left unimplemented on purpose — the bucket, region and key
  layout are the CTO's to decide, and a guess here fails in production rather
  than at boot.
- **The OTP flow is still in `../server`.** Port `auth.js`, `otp-service.js` and
  `sms-india-hub.js` into a `PublicModule` here, then retire the Express app.
- **No TOTP** on admin sign-in.
- **Roles are enforced but coarse.** `@RequiresDecide()` gives auditors 403 on
  mutations; the console does not yet hide those controls from them.
- **No pagination** on the queue or the audit trail (the latter caps at 200).
- **No automated tests.** The flows below were verified by hand with curl.

## Verified by hand

```
unauthenticated /admin/doctors                 401
app-session token on /admin/doctors            401
garbage token                                  401
wrong password                                 401, generic message
correct login                                  200, token + admin
queue order                                    oldest submittedAt first
approve with documents unreviewed              409 "…has not been reviewed yet."
approve with all required accepted             200, status -> approved
reject document with a 3-char note             400 "…at least 10 characters."
reject application with a 2-char reason        400
document link, no bucket configured            placeholder path, renders as SVG
seed run twice                                 0 created, 7 updated; no duplicate events
```
