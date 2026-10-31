# consultation_api

The backend for the teleconsultation platform. MongoDB Atlas, database
`consultation`. Serves both clients:

- `../consultation_app` — the Flutter app, patients and doctors
- `../consultation_admin` — the administrator console

## Two services, for now

| Directory | Stack | Port | Owns |
| --- | --- | --- | --- |
| `api/` | NestJS 11 + Mongoose | 4100 | the review queue, the administrator roster |
| `server/` | Express 5 + Mongoose | 4000 | the phone-OTP login flow |

Both connect to the **same Atlas database**, and nothing is duplicated between
them. `api/src/database/schemas/user.schema.ts` is a field-for-field port of
`server/src/models/user.js` precisely so the shared `users` collection has one
shape whichever service writes it.

This split is temporary. Porting `auth.js`, `otp-service.js` and
`sms-india-hub.js` into a `PublicModule` in `api/` retires `server/` entirely,
leaving one service and one deploy. Do that before deploying, not after — see
"Deploying" below for why.

## Running both

```bash
(cd api    && npm install && npm run build && npm run seed && npm start)
(cd server && npm install && npm run dev)
```

Each has its own `.env` (copy from `.env.example`). Check they are up:

```bash
curl localhost:4100/health   # {"ok":true,"database":{"name":"consultation",…}}
curl localhost:4000/health   # {"ok":true}
```

`api/npm run seed` is idempotent and creates one administrator plus seven doctor
applications covering every state the console renders. Details in
[api/README.md](api/README.md).

`server/npm run mongo:check` verifies the Atlas connection string on its own,
before any service is started — the fastest way to tell a bad password from a
missing IP allowlist entry.

## Secrets

Three, and they live in `.env` files that are gitignored:

| | Where | Who else may hold it |
| --- | --- | --- |
| `MONGODB_URI` | both services | nobody — no client ever holds one |
| `JWT_SECRET` | `server/.env` | app session tokens |
| `ADMIN_JWT_SECRET` | `api/.env` | console session tokens |
| `SMS_API_KEY` | `server/.env` | can send SMS on your account |

The two JWT secrets are deliberately different, and admin tokens additionally
carry `aud: admin-console` which `AdminJwtGuard` verifies. One compromised key
must not mint both a patient session and an approval-queue session.

## Deploying

Already deployed, on one Ubuntu VM at `103.127.31.153` with nginx in front and
both services bound to localhost. The host, the pm2 setup, the redeploy flow and
the live nginx vhost are all in **[DEPLOYMENT.md](DEPLOYMENT.md)** — read that
rather than reconstructing it from here.

nginx routes `/auth/*` and `/call/*` to Express on `:4000` and everything else
to NestJS on `:4100`, so both clients get a single base URL and never learn the
backend is split. That path split is why porting OTP first is worth it: with one
service the `/auth/` block never has to exist, and an app already in the store
needs no update when the split goes away.

The public name is `consult.nesliferesearch.com`. nginx and both client configs
are already on it; the DNS record is not, so it is **not serving yet** — see
"Domain and TLS" in [DEPLOYMENT.md](DEPLOYMENT.md) for the remaining step and
why it cannot be done from the server.

Atlas **Network Access** already lists the server's IP. If that ever lapses,
every request 502s and the error reads like a code bug rather than a firewall —
check the allowlist first.

## Not done yet

- OTP flow still in `server/` — port it and delete that directory.
- No document bucket. `DOCUMENTS_BUCKET` is unset, so document links are
  development placeholders and `DocumentUrlService` says so in the log.
- No TOTP on admin sign-in.
- No automated tests; the review flows were verified by hand with curl. The list
  of what was checked is in [api/README.md](api/README.md).
- `patients`, `doctor_fees` and `doctor_availability` collections are designed in
  [docs/DATA_MODEL.md](docs/DATA_MODEL.md) but have no endpoints yet, so the
  Flutter app's profile and practice-setup screens have nothing to talk to.
