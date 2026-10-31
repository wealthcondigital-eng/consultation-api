# Deployment

The backend runs on one Ubuntu VM, `103.127.31.153` (`neslifeconsult-prod`).
nginx is the only thing listening publicly; both Node services bind to
localhost and are reached through it, so the Flutter app and the admin console
get a single base URL and never learn the backend is split in two.

## What is where

| | Value |
| --- | --- |
| Host | `root@103.127.31.153`, Ubuntu 24.04 LTS, 2 vCPU / 3.8 GB / 77 GB |
| Code | `/srv/consultation/{api,server}` |
| Logs | `/var/log/consultation/*.log`, nginx in `/var/log/nginx/consultation.*.log` |
| Supervisor | pm2 7, boots via `systemctl` unit `pm2-root` |
| Base URL | `https://consult.nesliferesearch.com` — **not live yet**, see "Domain and TLS" |

```
                       ┌──────────── nginx :80 ────────────┐
  app / admin ────────>│ /auth/*, /call/*  ->  :4000       │
                       │ everything else   ->  :4100       │
                       └───────────────────────────────────┘
                              :4000 Express (OTP, signalling)
                              :4100 NestJS  (admin, review queue)
                                       │
                                       └──> MongoDB Atlas, db `consultation`
```

## Domain and TLS

The public name is **`consult.nesliferesearch.com`**. It replaced
`consult.aaryad.com`, which was deleted at the registrar.

Server side is done: nginx `server_name` and the certbot redirect guard are on
the new name, `nginx -t` passes, and the API answers on it — verified past DNS
with `curl --resolve`. What is *not* done is the DNS record and therefore the
certificate.

| | State |
| --- | --- |
| nginx `server_name` | ✅ `consult.nesliferesearch.com` |
| DNS A record | ❌ still Hostinger's shared-hosting pool, not `103.127.31.153` |
| TLS certificate | ❌ still the dead `consult.aaryad.com` cert (expires 2026-11-29) |
| Flutter / admin config | ✅ both default to `https://consult.nesliferesearch.com` |

The cert paths in the nginx config deliberately still point at the old
`consult.aaryad.com` files. They exist and are valid, so nginx keeps loading.
Pointing them at a certificate that has not been issued yet makes nginx refuse
to start — so leave them until certbot rewrites them, and delete the old cert
only *after* the new one exists.

### The DNS blocker

`nesliferesearch.com` is on Hostinger (`ns1/ns2.dns-parking.com`). Querying the
authoritative nameserver directly shows `consult` answered from Hostinger's
hosting pool — two A records **and two AAAA records**, TTL 60, and the addresses
differ on every query:

```bash
dig +short @ns1.dns-parking.com consult.nesliferesearch.com A
dig +short @ns1.dns-parking.com consult.nesliferesearch.com AAAA
```

Rotating answers on a 60s TTL mean these are not hand-entered records — the
subdomain is attached to a Hostinger **hosting plan**, so editing the DNS tab
alone does not hold. Whoever owns that Hostinger account has to:

1. hPanel → Hosting → Subdomains → delete `consult` (detaches it from the pool)
2. hPanel → Domains → DNS → delete the `consult` A **and AAAA** records, then
   add one A record: `consult` → `103.127.31.153`

Nothing on this server or in the repo can substitute for that step.

### Finishing TLS

Once the two `dig` calls above return `103.127.31.153` and *nothing*, run:

```bash
bash /srv/consultation/finish-tls.sh
```

It re-checks DNS and refuses to continue if either answer is wrong, then issues
the certificate, deletes the `consult.aaryad.com` cert, and runs `verify.sh`.
The DNS guard matters: Let's Encrypt allows only **5 failed validations per
hostname per hour**, and a premature `certbot` run spends one for nothing.

## Push notifications are not optional either

Everything the app tells someone when it is not open goes through Firebase
Cloud Messaging: the ringing handset for an instant consultation, the "booked"
confirmation, and the reminders at 30, 15, 5 and 2 minutes before an
appointment. All of it is off — silently — unless the API has a credential.

```
# api/.env
FIREBASE_SERVICE_ACCOUNT=/srv/consultation/api/firebase-service-account.json
```

The file is the service-account JSON from Firebase console → Project settings →
Service accounts → Generate new private key, for **the same project the app is
built against** (`projectId` in the Flutter app's `lib/firebase_options.dart`;
today `online-consultation-37554`). A key from another project authenticates
fine and then fails every send with `messaging/mismatched-credential`, which
looks identical from the outside to having no key at all.

```
chown consultation:consultation /srv/consultation/api/firebase-service-account.json
chmod 600 /srv/consultation/api/firebase-service-account.json
```

Without it, a doctor whose app is closed cannot be rung at all. Matching now
offers an instant consultation to a doctor who is **Online** even when their
app has stopped checking in, as long as they have a registered device — the
push is what reaches them. By default Online stays Online until the doctor
switches it off, however long the app has been closed. The patient listing
applies the same rule, so it shows exactly the doctors matching would ring. To
cap how long an Online doctor stays reachable after the app last checked in:

```
# api/.env — optional; unset or 0 means no cap
PUSH_REACHABLE_HOURS=12
```

It signs as the whole Firebase project. It does not belong in the repository,
and in particular it does not belong in the Flutter app directory — anything
sitting there can end up packed into an APK, where it can be read straight back
out.

### Checking it took

```
curl -s https://api.nesliferesearch.com/health | jq .push
# { "configured": true }
```

`false` there is the whole failure: every route answers correctly, the
appointment still appears on both diaries, `/notifications` still lists
everything — and no phone ever makes a sound. It is discovered by somebody
missing a 9 AM consultation, days later, rather than by whoever deployed.

The boot log says the same thing, once:

```
[PushService] push ready for project online-consultation-37554
# or
[PushService] FIREBASE_SERVICE_ACCOUNT is not set — push notifications are off.
```

### How a reminder actually gets sent

Booking writes ten rows in `notifications` — a confirmation and four reminders,
for the patient and for the doctor — each stamped with the moment it becomes
due. `NotificationsScheduler` sweeps every twenty seconds for rows that have
come due and not gone out, claims each one with an atomic update and sends it.

Two consequences worth knowing:

  * **A restart loses nothing.** The reminders are rows, not timers. Whatever
    came due while the process was down is still sitting there unclaimed and
    goes out on the next sweep — up to twenty minutes late, after which it is
    retired unsent rather than buzzing a phone about an appointment that has
    already happened.
  * **Running two API instances is safe.** The claim is a `findOneAndUpdate`
    matching on `pushedAt: null`, so only one of them sends any given reminder.

## Video calls: what has to be configured

A call is negotiated through the API (`/consultations/:id/signal`) and then the
media goes **directly between the two phones**. Two things decide whether that
last part succeeds.

### TURN is not optional

STUN only lets a phone discover its own public address. That is enough when one
side can be reached directly — two devices on the same wifi, say. Two phones on
mobile data are usually behind carrier-grade NAT, where neither can be reached
and the media has to be **relayed**. Without TURN the app connects on wifi and
fails on mobile, which reads as a flaky app rather than as missing
infrastructure.

Install coturn on this box (it has the ports free) and put the secret in
`api/.env`:

```bash
apt install coturn
# /etc/turnserver.conf
#   listening-port=3478
#   fingerprint
#   use-auth-secret
#   static-auth-secret=<a long random string>
#   realm=consult.nesliferesearch.com
#   no-multicast-peers
#   min-port=49160
#   max-port=49200
systemctl enable --now coturn
ufw allow 3478/tcp && ufw allow 3478/udp && ufw allow 49160:49200/udp
```

```ini
# api/.env
TURN_URLS=turn:consult.nesliferesearch.com:3478?transport=udp,turn:consult.nesliferesearch.com:3478?transport=tcp
TURN_SECRET=<the same static-auth-secret>
TURN_CREDENTIAL_TTL_SECONDS=3600
```

The API mints a short-lived credential per user from that secret, so nothing
long-lived is handed to a phone and no credential is compiled into the APK. With
`TURN_URLS` unset the API serves STUN only and says nothing — the calls simply
fail on mobile networks, so check `GET /consultations/ice-servers` returns a
`turn:` entry before blaming the app.

`STUN_URLS` is overridable too and defaults to Google's.

### Signalling state is per process

`SignallingService` holds each call's SDP and ICE in memory. Two workers would
each hold half of a negotiation and no call would connect. **The API must stay in
pm2 fork mode with a single instance** — which it already is, for the same
reason the Express signalling was. Scaling past one instance means moving this
to Redis, not adding a worker.

### nginx

```nginx
client_max_body_size 12m;   # certificates are up to 10 MB
proxy_read_timeout 65s;     # polls are short, but keep headroom
```

The `/call/*` block can stay for now; the app no longer uses it (signalling moved
into the API, where it is authenticated and scoped to the consultation). It goes
away with the rest of `server/`.

## Payments are not optional either

Same shape as push and TURN: the code ships, the secrets do not. `redeploy.sh`
deliberately holds back both `.env` files, so a deploy that carries the
`payments` module still lands on a server that cannot take money — and the
symptom is not an obvious one. The app gets as far as a correct fee breakdown,
because `GET /payments/quote` needs no gateway, and only fails at the moment
the patient taps Pay:

> Online payment is not available right now. Please try again later.

That sentence has exactly one source: `PaymentsService.assertConfigured`, which
means `RAZORPAY_KEY_ID` or `RAZORPAY_KEY_SECRET` is unset in
`/srv/consultation/api/.env`. Nothing else produces it.

```ini
# /srv/consultation/api/.env
RAZORPAY_KEY_ID=rzp_test_xxxxxxxxxxxx
RAZORPAY_KEY_SECRET=<from the dashboard, shown once>
RAZORPAY_WEBHOOK_SECRET=<the same string pasted into the dashboard webhook>
PLATFORM_FEE_RUPEES=50
```

Then `pm2 restart consultation-api`. The boot log says nothing on success —
there is no "payments ready" line, because a key that is merely *present* proves
nothing. Check it end to end instead:

```bash
curl -s -o /dev/null -w '%{http_code}
' -X POST https://api.nesliferesearch.com/payments/order
# 401 = mounted and guarded. 404 = the build did not take.

curl -s -o /dev/null -w '%{http_code}
' -X POST https://api.nesliferesearch.com/payments/webhook
# 400 = mounted and rejecting unsigned bodies, which is correct.
```

### The webhook is the half that is easy to forget

Verification by the app covers the ordinary case: the patient pays, the handset
reports it, the server checks the signature. The webhook covers every case where
that second step never happens — the app was killed mid-payment, the network
dropped after the patient paid inside GPay, the handset went flat on the success
screen. Money taken with no consultation filed is the worst outcome this flow
has, and the webhook is the only thing that closes it.

Register it at Dashboard → Account & Settings → Webhooks:

| Field | Value |
| ----- | ----- |
| URL | `https://api.nesliferesearch.com/payments/webhook` |
| Secret | must equal `RAZORPAY_WEBHOOK_SECRET` byte for byte |
| Events | `payment.captured`, `payment.failed`, `order.paid`, `refund.processed` |

nginx already routes it: `/payments/*` is not `/auth/*` or `/call/*`, so it
falls through to :4100 with everything else. No nginx change is needed.

**The signature is computed over the raw request body.** `main.ts` boots with
`{ rawBody: true }` for this one route. Anything that reformats the body in
transit — a proxy that re-serialises JSON, a body-parser that runs first —
breaks every webhook with a mismatch that looks exactly like a wrong secret.

### Going live

Live keys need KYC complete on the Razorpay account. Swap `RAZORPAY_KEY_ID` and
`RAZORPAY_KEY_SECRET` for the `rzp_live_` pair, create a **second** webhook
against live mode with its own secret, and restart. The app needs no rebuild: it
reads the key id off the order, and only falls back to the one compiled into the
binary if that call fails.

## Getting two phones onto a call

1. **Deploy** (see "Shipping a new build"), then check the flow is mounted:

   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' -X POST https://api.nesliferesearch.com/consultations/instant
   # 401 = mounted and guarded. 404 = the build did not take.
   ```

2. **Make the doctor's number an approved doctor.** A doctor is only offered
   calls once their registration is approved, and that is a decision an
   administrator makes in the console. For a test, from `api/`:

   ```bash
   node ../scripts/ready-doctor.mjs +919876543210 "Amit Verma" Cardiologist 500
   ```

   There is deliberately no API route that does this.

3. **Doctor's phone** — sign in with that number, land on the doctor home
   screen, tap the presence dial to go **Online**. Leave the app on that screen:
   its incoming-call poll is also the presence heartbeat, and a doctor nobody is
   polling drops out of matching after 90 seconds.

4. **Patient's phone** — sign in with a different number, complete the profile,
   then **Consult Now → Connect Now → Video**. The doctor appears under Verified
   Doctors with an "available now" flag, and the request rings them within a few
   seconds.

5. **Doctor answers** the banner at the top of their home screen. Both phones
   open the call screen, the timer starts from the server's clock, and either
   side hanging up ends it on both.

What each side should see if something is wrong:

| Symptom | Cause |
| --- | --- |
| "No doctor was available" after 3 min | doctor not approved, not online, or their app was backgrounded for 90s |
| Rings, but the doctor sees nothing | the doctor's app is not on the home screen, so nothing is polling |
| Both show "Connecting…" forever | no TURN, or its ports are blocked. Check `GET /consultations/ice-servers` |
| "Allow camera and microphone access" | permission denied on that phone; grant it in Android settings |
| One side freezes when the screen dims | should not happen — the call screen holds a wakelock |

## Routine operations

```bash
pm2 list                      # status of both services
pm2 logs consultation-api     # NestJS
pm2 logs consultation-auth    # Express
bash /srv/consultation/verify.sh   # exercise every endpoint, print a pass/fail table
```

`verify.sh` is safe to run against production. The mutating review routes are
probed with a doctor id that cannot exist, so a `404` proves the route is
mounted and the admin guard let the request through without touching a real
record. Admin OTP is requested for a number that is not the seeded
administrator, which the service answers without sending an SMS.

## Shipping a new build

From a machine with the source:

```bash
tar -czf /tmp/consultation_api.tar.gz \
  --exclude=node_modules --exclude=dist --exclude=.mongo-data \
  api server docs README.md
scp /tmp/consultation_api.tar.gz root@103.127.31.153:/tmp/
ssh root@103.127.31.153 '/srv/consultation/redeploy.sh /tmp/consultation_api.tar.gz'
```

`redeploy.sh` holds back the two `.env` files, reinstalls dependencies, rebuilds
NestJS, refuses to restart if `dist/main.js` did not appear, then reloads and
verifies. The previous release and both env files are copied to `/srv/backups/`
first.

## Process supervision

Both services run in pm2 **fork** mode with a single instance, deliberately.
The Express service's signalling routes keep SDP and ICE candidates in
per-process `Map`s, so a second worker would answer half the polls from an
empty store and calls would fail to connect. Cluster mode is only safe once
that state moves into Mongo or Redis.

## Things that bit us, so they don't again

**DHCP on this host hands out no DNS servers.** `resolvectl status` showed
`Current Scopes: none` and every `apt` and `npm` call failed with "Temporary
failure resolving". Fixed by setting `DNS=1.1.1.1 8.8.8.8` in
`/etc/systemd/resolved.conf` — deliberately not in netplan, so applying it
could not drop the SSH session. If DNS ever breaks again, check that file first.

**Ubuntu's mirrors resolve to IPv6, and this host has no IPv6 route.** apt hung
until forced to IPv4 via `/etc/apt/apt.conf.d/99force-ipv4`. Confirmed since:
`ip -6 addr show scope global` prints nothing and IPv6 egress fails outright.
There is no IPv6 on this box at all.

**A leftover AAAA record fails certbot, and the error names IPv6 only in
passing.** The first `certbot --nginx -d consult.nesliferesearch.com` returned
`Invalid response from http://…/.well-known/acme-challenge/…: 404` against
`2a02:4780:4b:…` — a Hostinger IPv6 address. Let's Encrypt **prefers AAAA over
A** and only falls back to IPv4 when the v6 connection fails to *establish*; a
404 is a successful connection with wrong content, so it is a hard failure with
no retry on the A record. Consequence: fixing the A record while leaving an
AAAA record in place reproduces the identical error. Both have to change.

The same applies to the app, not just certbot: with no IPv6 on this host, any
surviving AAAA record makes phones on IPv6-capable networks hang on a dead
address, which reads like an intermittent app bug rather than DNS.

**Atlas rejects anything not on its allowlist.** The server's IP must be listed
under Atlas → Network Access. Without it, Mongoose fails only after its retries
and the error reads like a code bug. The Express service awaits the connection
*before* it listens, so it crash-loops rather than serving errors; NestJS's
`MongooseModule` blocks module init, so it never reaches `app.listen` either.
Neither service can serve a single request without the database, which is why
the allowlist is the first thing to check when everything is 502.

**2 GB of swap** was added at `/swapfile`; `nest build` on a 2 vCPU box with
3.8 GB is close enough to the edge to be worth the insurance.

## Still to do

- **Point the DNS at this server.** The one remaining blocker, and it is not on
  this machine — see "Domain and TLS". Everything else for the cutover is done.
- **TLS.** `bash /srv/consultation/finish-tls.sh` the moment DNS resolves. The
  app must not ship against plain HTTP; `network_security_config.xml` forbids
  cleartext to non-loopback hosts, so an `http://` base URL is refused by
  Android before the request leaves the device.
- **Rotate the credentials that were shared in chat** — the root password (it
  was pasted into a chat transcript and must be considered public), and
  the SMS gateway key and Mongo password that were pasted into env files.
  Prefer an SSH key and `PasswordAuthentication no`.
- **Retire `server/`.** Porting the OTP flow into a `PublicModule` in `api/`
  removes the `/auth/` nginx block, the second `.env`, and the split entirely.
  Doing it before the app ships means an app already in the store needs no
  update when the split goes away.
- **Move signalling state out of process memory** so the API can scale past one
  instance.
- No document bucket: `DOCUMENTS_BUCKET` is unset, so document links are
  placeholders served by the API itself.
