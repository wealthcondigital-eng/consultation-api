# Consultation API

Node + Express. Owns login: it generates the one-time code, sends it through
**SMS India Hub**, checks it, and issues the session token the Flutter app
stores.

This service exists so two secrets stay off the phone — the SMS gateway API key
and the JWT signing secret. Anything compiled into the APK can be extracted from
it, and that API key can send messages on your account.

Storage sits behind a small interface (`src/store/`) with two implementations.
It runs on **in-memory storage by default**, so the OTP flow works with no
database at all; moving to MongoDB later is one line in `.env`.

---

## 1. Run it now — no database

```bash
cd server
npm install
cp .env.example .env      # PowerShell: Copy-Item .env.example .env
```

Fill in three things in `.env`:

- `JWT_SECRET` — generate one, do not invent it by hand:

  ```bash
  node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
  ```

- `SMS_API_KEY`, `SMS_SENDER_ID` — from your SMS India Hub dashboard.

`STORAGE` is already `memory` and `MONGODB_URI` is ignored. Then:

```bash
npm run dev
```

```
[store] in-memory - nothing is written to disk
[api] listening on http://localhost:4000
[api] users and codes are lost when this process stops
```

**What in-memory means:** users and codes live in the process, so a restart
signs everyone out and they request a fresh code. Survivable for login, which is
why this is a reasonable place to start — and not survivable for consultations,
payments or records, which is why those wait for section 3.

### Developing without spending SMS credits

Set `SMS_DRY_RUN=true`. The server prints the message it *would* have sent and
skips the gateway:

```
[sms] DRY RUN -> 9109992291: 2322 is your OTP to login to Wealthcon Neslife Education Platform. Valid for 10 minutes. Do not share this with anyone.
```

Take the code from the log and type it into the app. With `SMS_DRY_RUN=false` a
real send logs its gateway job id instead:

```
[sms] sent to 9109992291 (job 114479960)
```

If the gateway refuses, the reason is logged verbatim — that line is how you
tell a bad key from an empty credit balance from a template mismatch:

```
[sms] gateway rejected the send: ErrorCode=002 ErrorMessage=Insufficient Credit
```

---

## 2. Pointing the app at it

`AppConfig.apiBaseUrl` defaults to `http://10.0.2.2:4000` — the Android
emulator's address for your machine. Override it for anything else:

```bash
# iOS simulator
flutter run --dart-define=API_BASE_URL=http://localhost:4000

# Physical device on the same Wi-Fi (your machine's LAN IP)
flutter run --dart-define=API_BASE_URL=http://192.168.1.14:4000

# Deployed
flutter run --dart-define=API_BASE_URL=https://api.yourdomain.com
```

On a physical device `10.0.2.2` means nothing, so the connection hangs until the
app's 20-second timeout — that is what "Could not reach the server at ..." is
telling you. Windows Firewall may also need to allow inbound TCP 4000.

Plain HTTP is permitted only for loopback addresses, per
`android/app/src/main/res/xml/network_security_config.xml` and the
`NSAllowsLocalNetworking` key in `ios/Runner/Info.plist`. A deployed API must be
HTTPS.

---

## 3. MongoDB, when you are ready

Set `STORAGE=mongo` and `MONGODB_URI`, and restart. Nothing else changes —
the routes and the OTP service never reference Mongoose. The same test suite
runs against both stores, which is what keeps them interchangeable.

### Option A — MongoDB Atlas (hosted, free tier)

1. Sign up at <https://www.mongodb.com/cloud/atlas> and create a project.
2. **Build a Database** → **M0** (free) → a region near your users
   (`ap-south-1` / Mumbai for India).
3. **Database Access** → **Add New Database User**. Built-in role **Read and
   write to any database**. Save the password — Atlas will not show it again.
4. **Network Access** → **Add IP Address**. While developing, *Add Current IP
   Address*; once deployed, your server's static IP. `0.0.0.0/0` works but means
   anyone with the password can connect from anywhere.
5. **Database** → **Connect** → **Drivers** → copy the connection string, then
   **insert the database name** before the `?` — Atlas leaves it out, and
   without it you silently write to Mongo's `test` database:

   ```
   mongodb+srv://appuser:s3cret@cluster0.abcde.mongodb.net/consultation?retryWrites=true&w=majority
   ```

   If the password contains `@ : / ? # [ ] %`, percent-encode it
   (`p@ss` → `p%40ss`) or the URI will not parse.

### Option B — MongoDB locally

Windows: install MongoDB Community Server from
<https://www.mongodb.com/try/download/community>, leaving *Install MongoDB as a
Service* ticked. `Get-Service MongoDB` should report `Running`. Your URI is
`mongodb://127.0.0.1:27017/consultation`.

With Docker instead:

```bash
docker run -d --name mongo -p 27017:27017 -v mongo-data:/data/db mongo:8
```

Or, with neither installed, run the `mongod` binary that
`mongodb-memory-server` downloads for the tests:

```bash
npm run mongo:dev     # 127.0.0.1:27017, data in server/.mongo-data
```

That last one is a development convenience, not a way to run in production.

### What gets created

No schema step and no migrations. Mongo creates the database and its collections
on first write, and Mongoose builds the indexes at startup:

| Collection    | Holds                           | Indexes                                                       |
| ------------- | ------------------------------- | ------------------------------------------------------------- |
| `users`       | One document per verified phone | `phone` unique                                                |
| `otprequests` | Codes in flight, hashed         | `verificationId` unique; `phone + createdAt`; TTL on `purgeAt` |

The TTL index is why the OTP collection never needs cleaning up — Mongo deletes
each document once `purgeAt` passes. The in-memory store does the same sweep by
hand on each write.

---

## 4. Endpoints

| Method | Path                | Auth   | Purpose                                               |
| ------ | ------------------- | ------ | ----------------------------------------------------- |
| `GET`  | `/health`           | —      | Liveness check                                        |
| `POST` | `/auth/otp/request` | —      | Send a code to a phone number                         |
| `POST` | `/auth/otp/verify`  | —      | Check the code, create/return the user, issue a token |
| `GET`  | `/auth/me`          | Bearer | Confirm a stored token is still good                  |
| `POST` | `/auth/signout`     | Bearer | Currently a no-op; the app discards the token         |

Errors are always `{ "error": { "code": "...", "message": "..." } }`, and the
`message` is already worded for the user — the app shows it verbatim.

```bash
curl -X POST http://localhost:4000/auth/otp/request \
  -H 'content-type: application/json' \
  -d '{"phone":"+919109992291"}'
# -> {"verificationId":"3f2b...","expiresAt":"...","resendAfterSeconds":30}

curl -X POST http://localhost:4000/auth/otp/verify \
  -H 'content-type: application/json' \
  -d '{"verificationId":"3f2b...","code":"2322"}'
# -> {"token":"eyJ...","expiresInSeconds":2592000,"user":{...},"isNewUser":true}
```

---

## 5. Login policy, and where to change it

All of it lives in `.env`; the defaults are in `src/config/env.js`.

| Setting                       | Default | Effect                                                                                                    |
| ----------------------------- | ------- | --------------------------------------------------------------------------------------------------------- |
| `OTP_LENGTH`                  | 4       | Digits in the code. **Must match `OtpCode.length`** in the app — it draws that many boxes.                 |
| `OTP_TTL_MINUTES`             | 10      | Keep in step with the "Valid for 10 minutes" wording in the template.                                      |
| `OTP_MAX_ATTEMPTS`            | 5       | Wrong guesses before the code is dead. This, not the hash, is what protects a four-digit code.             |
| `OTP_RESEND_COOLDOWN_SECONDS` | 30      | Matches `OtpVerificationController.resendCooldown`.                                                        |
| `OTP_MAX_SENDS_PER_WINDOW`    | 5       | Codes one number may request per window — your SMS bill's ceiling.                                         |
| `OTP_SEND_WINDOW_MINUTES`     | 60      | That window.                                                                                              |
| `JWT_TTL_DAYS`                | 30      | How long a phone stays signed in. Changing `JWT_SECRET` signs everyone out and voids codes in flight.      |

Codes are stored as an HMAC-SHA256 digest keyed by `JWT_SECRET` and bound to the
phone number, so neither a database dump nor a heap dump hands over live codes.
With only 10,000 possible four-digit codes the digest is not the real defence —
`OTP_MAX_ATTEMPTS` is. Raise `OTP_LENGTH` to 6 (and the app's `OtpCode.length`
with it) if you want the code itself to carry the weight.

---

## 6. Tests

```bash
npm test
```

28 tests: the full login suite run twice, once per store. The Mongo pass
downloads a `mongod` binary (~100 MB) into `node_modules` on the first run and
is offline afterwards. Only the SMS gateway is stubbed, via `SMS_DRY_RUN`.

---

## 7. Not done yet

The patient, doctor and admin records still live in Supabase and are **not**
reachable: they were guarded by RLS policies reading the Firebase ID token's
`sub` claim, and that token no longer exists. Moving them here — behind
`requireAuth`, keyed by the `users` id this service issues — is the next step,
and wants `STORAGE=mongo` first, since those records cannot live in memory.
`src/routes/auth.js` and `src/store/` are the pattern to follow.
