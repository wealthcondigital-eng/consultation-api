// End-to-end cover for the login flow.
//
// The whole suite runs twice: once against the in-memory store, once against a
// real MongoDB started in memory. That is the point — the two implementations
// have to be interchangeable, because switching between them is a single
// environment variable and no other code changes.
//
//   npm test
//
// The Mongo pass downloads a mongod binary (~100 MB) into node_modules on the
// first run; later runs are offline. Nothing is stubbed except the SMS gateway:
// `SMS_DRY_RUN` makes the sender print the code instead of spending a credit,
// and the tests read the code back out of the store the same way the server
// does.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';

// Set before anything imports `config` — it reads the environment once, at
// module load, and validates it there.
process.env.STORAGE = 'memory';
process.env.JWT_SECRET = 'test-secret-not-for-real-use';
process.env.SMS_API_KEY = 'TEST_KEY';
process.env.SMS_SENDER_ID = 'WEALTM';
process.env.SMS_TEMPLATE =
  '{otp} is your OTP to login to Wealthcon Neslife Education Platform. Valid for 10 minutes. Do not share this with anyone.';
process.env.SMS_DRY_RUN = 'true';
process.env.OTP_LENGTH = '4';
process.env.OTP_MAX_ATTEMPTS = '3';
// Off by default so the tests can request several codes in a row; the two
// rate-limit tests set their own values.
process.env.OTP_RESEND_COOLDOWN_SECONDS = '0';
process.env.OTP_MAX_SENDS_PER_WINDOW = '100';
// Every request here comes from one address; the per-device cap has its own
// test in rate-limit.test.js.
process.env.OTP_IP_REQUESTS_PER_WINDOW = '10000';
process.env.OTP_IP_VERIFIES_PER_WINDOW = '10000';
// The Play-review login: a fixed code, never texted.
process.env.OTP_REVIEW_ACCOUNTS = '+911234567890:4821';

const { config } = await import('../src/config/env.js');
const { setStore, getStore } = await import('../src/store/index.js');
const { createMemoryStore } = await import('../src/store/memory-store.js');
const { createApp } = await import('../src/app.js');

let server;
let baseUrl;

before(async () => {
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server?.close());

async function post(path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

/// Recovers the code the server just issued.
///
/// Only the digest is stored, so this brute-forces the four-digit space the
/// same way the rate limiter is there to prevent — which is exactly the point:
/// 10,000 guesses is nothing without `OTP_MAX_ATTEMPTS`.
async function codeFor(verificationId) {
  const record = await getStore().otp.findByVerificationId(verificationId);

  for (let i = 0; i < 10 ** config.otp.length; i++) {
    const candidate = String(i).padStart(config.otp.length, '0');
    const digest = crypto
      .createHmac('sha256', config.jwt.secret)
      .update(`${record.phone}:${candidate}`)
      .digest('hex');
    if (digest === record.codeHash) return candidate;
  }

  throw new Error('no code matched the stored digest');
}

/// The suite, parameterised only by which store is installed.
///
/// Every phone number is derived from `prefix` so the two passes cannot
/// collide through a shared rate-limit window or a shared user record.
function authSuite(prefix) {
  describe('POST /auth/otp/request', () => {
    it('issues a verification id and stores a hashed code', async () => {
      const phone = `${prefix}01`;
      const { status, body } = await post('/auth/otp/request', { phone });

      assert.equal(status, 202);
      assert.ok(body.verificationId);
      assert.equal(body.resendAfterSeconds, 0);

      const stored = await getStore().otp.findByVerificationId(
        body.verificationId,
      );

      assert.equal(stored.phone, phone);
      assert.equal(stored.attempts, 0);
      assert.equal(stored.consumedAt, null);
      // The digits themselves must not be recoverable from the record.
      assert.match(stored.codeHash, /^[0-9a-f]{64}$/);
      assert.ok(stored.expiresAt > new Date());
    });

    it('rejects a number that is not E.164', async () => {
      const { status, body } = await post('/auth/otp/request', {
        phone: '9109992291',
      });

      assert.equal(status, 400);
      assert.equal(body.error.code, 'phone_invalid');
    });

    it('refuses a resend inside the cooldown', async () => {
      const previous = config.otp.resendCooldownSeconds;
      config.otp.resendCooldownSeconds = 60;

      try {
        const phone = `${prefix}02`;
        await post('/auth/otp/request', { phone });
        const { status, body } = await post('/auth/otp/request', { phone });

        assert.equal(status, 429);
        assert.equal(body.error.code, 'otp_resend_too_soon');
        assert.ok(body.error.retryAfterSeconds > 0);
      } finally {
        config.otp.resendCooldownSeconds = previous;
      }
    });

    it('refuses more than the allowed sends per window', async () => {
      const previous = config.otp.maxSendsPerWindow;
      config.otp.maxSendsPerWindow = 2;

      try {
        const phone = `${prefix}03`;
        await post('/auth/otp/request', { phone });
        await post('/auth/otp/request', { phone });
        const { status, body } = await post('/auth/otp/request', { phone });

        assert.equal(status, 429);
        assert.equal(body.error.code, 'otp_send_limit_reached');
      } finally {
        config.otp.maxSendsPerWindow = previous;
      }
    });
  });

  describe('POST /auth/otp/verify', () => {
    it('creates the user and issues a token on the right code', async () => {
      const phone = `${prefix}04`;
      const requested = await post('/auth/otp/request', { phone });
      const code = await codeFor(requested.body.verificationId);

      const { status, body } = await post('/auth/otp/verify', {
        verificationId: requested.body.verificationId,
        code,
      });

      assert.equal(status, 200);
      assert.equal(body.isNewUser, true);
      assert.equal(body.user.phone, phone);
      assert.ok(body.token);
      assert.equal(body.expiresInSeconds, config.jwt.ttlDays * 24 * 60 * 60);
      assert.ok(body.user.lastLoginAt, 'the sign-in should be recorded');

      // The token is what the app sends back, so it has to identify the record.
      const me = await fetch(`${baseUrl}/auth/me`, {
        headers: { authorization: `Bearer ${body.token}` },
      });
      assert.equal(me.status, 200);
      assert.equal((await me.json()).user.id, body.user.id);
    });

    it('returns the same user on a second sign-in', async () => {
      const phone = `${prefix}04`;
      const requested = await post('/auth/otp/request', { phone });
      const code = await codeFor(requested.body.verificationId);

      const { body } = await post('/auth/otp/verify', {
        verificationId: requested.body.verificationId,
        code,
      });

      assert.equal(body.isNewUser, false);
    });

    it('records the role only when the account is created', async () => {
      const phone = `${prefix}05`;

      const first = await post('/auth/otp/request', { phone });
      const created = await post('/auth/otp/verify', {
        verificationId: first.body.verificationId,
        code: await codeFor(first.body.verificationId),
        role: 'doctor',
      });
      assert.equal(created.body.user.role, 'doctor');

      // A doctor who later opens the patient journey stays a doctor.
      const second = await post('/auth/otp/request', { phone });
      const returning = await post('/auth/otp/verify', {
        verificationId: second.body.verificationId,
        code: await codeFor(second.body.verificationId),
        role: 'patient',
      });
      assert.equal(returning.body.user.role, 'doctor');
    });

    it('counts a wrong code against the limit, then locks it', async () => {
      const requested = await post('/auth/otp/request', {
        phone: `${prefix}06`,
      });
      const { verificationId } = requested.body;
      const code = await codeFor(verificationId);
      const wrong = code === '0000' ? '1111' : '0000';

      for (let attempt = 1; attempt < config.otp.maxAttempts; attempt++) {
        const { status, body } = await post('/auth/otp/verify', {
          verificationId,
          code: wrong,
        });
        assert.equal(status, 400);
        assert.equal(body.error.code, 'otp_incorrect');
        assert.equal(
          body.error.attemptsRemaining,
          config.otp.maxAttempts - attempt,
        );
      }

      // The last wrong guess exhausts it...
      await post('/auth/otp/verify', { verificationId, code: wrong });

      // ...and the *correct* code no longer works, which is the point.
      const { status, body } = await post('/auth/otp/verify', {
        verificationId,
        code,
      });
      assert.equal(status, 429);
      assert.equal(body.error.code, 'otp_attempts_exhausted');
    });

    it('will not accept the same code twice', async () => {
      const requested = await post('/auth/otp/request', {
        phone: `${prefix}07`,
      });
      const { verificationId } = requested.body;
      const code = await codeFor(verificationId);

      await post('/auth/otp/verify', { verificationId, code });
      const { status, body } = await post('/auth/otp/verify', {
        verificationId,
        code,
      });

      assert.equal(status, 400);
      assert.equal(body.error.code, 'otp_already_used');
    });

    it('rejects an expired code', async () => {
      const requested = await post('/auth/otp/request', {
        phone: `${prefix}08`,
      });
      const { verificationId } = requested.body;
      const code = await codeFor(verificationId);

      // Faster than waiting ten minutes, and it exercises the same branch.
      await getStore().otp.update(verificationId, {
        expiresAt: new Date(Date.now() - 1000),
      });

      const { status, body } = await post('/auth/otp/verify', {
        verificationId,
        code,
      });

      assert.equal(status, 400);
      assert.equal(body.error.code, 'otp_expired');
    });

    it('rejects an unknown verification id', async () => {
      const { status, body } = await post('/auth/otp/verify', {
        verificationId: crypto.randomUUID(),
        code: '1234',
      });

      assert.equal(status, 400);
      assert.equal(body.error.code, 'otp_expired');
    });
  });

  describe('GET /auth/me', () => {
    it('refuses a request with no token', async () => {
      const response = await fetch(`${baseUrl}/auth/me`);
      assert.equal(response.status, 401);
      assert.equal((await response.json()).error.code, 'session_missing');
    });

    it('refuses a token this server did not sign', async () => {
      const response = await fetch(`${baseUrl}/auth/me`, {
        headers: { authorization: 'Bearer not.a.jwt' },
      });
      assert.equal(response.status, 401);
      assert.equal((await response.json()).error.code, 'session_invalid');
    });

    it('refuses a well-formed token for a user that does not exist', async () => {
      const { issueAccessToken } = await import('../src/services/tokens.js');
      const orphan = issueAccessToken({
        id: '0'.repeat(24),
        phone: `${prefix}99`,
        role: null,
      });

      const response = await fetch(`${baseUrl}/auth/me`, {
        headers: { authorization: `Bearer ${orphan}` },
      });
      assert.equal(response.status, 401);
      assert.equal((await response.json()).error.code, 'session_invalid');
    });
  });
}

describe('in-memory store', () => {
  before(() => setStore(createMemoryStore()));

  // `+9199000000xx` — a reserved-looking range, and distinct from the Mongo
  // pass so neither can see the other's rate-limit history.
  authSuite('+91990000');

  // The Play-review login. Fixed code, so a reviewer with no SIM of ours can
  // sign in; and only that code — it is still a login.
  describe('a store-review number', () => {
    const phone = '+911234567890';

    it('signs in with its fixed code', async () => {
      const requested = await post('/auth/otp/request', { phone });
      assert.equal(requested.status, 202);

      const { status, body } = await post('/auth/otp/verify', {
        verificationId: requested.body.verificationId,
        code: '4821',
      });
      assert.equal(status, 200);
      assert.equal(body.user.phone, phone);
      assert.ok(body.token);
    });

    it('refuses any other code', async () => {
      const requested = await post('/auth/otp/request', { phone });
      const { status } = await post('/auth/otp/verify', {
        verificationId: requested.body.verificationId,
        code: '0000',
      });
      assert.notEqual(status, 200);
    });
  });
});

describe('mongo store', () => {
  let mongo;
  let disconnect;

  before(async () => {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    mongo = await MongoMemoryServer.create();

    // `config` was already built from the environment above, so the URI is set
    // on it directly rather than through `process.env`.
    config.mongoUri = mongo.getUri('consultation-test');

    const { connectMongo, disconnectMongo } = await import('../src/db/mongo.js');
    const { createMongoStore } = await import('../src/store/mongo-store.js');

    await connectMongo();
    disconnect = disconnectMongo;
    setStore(createMongoStore());
  });

  after(async () => {
    await disconnect?.();
    await mongo?.stop();
  });

  authSuite('+91991111');

  // A deleted account's number signs up again straight away — there is no
  // longer a cooling-off period. Only meaningful against Mongo: a leftover
  // hold row from before the change must not block anybody either.
  describe('a number whose account was deleted', () => {
    const phone = '+919911119999';

    it('can ask for a code straight away', async () => {
      const { DeletedAccount, hashPhone } = await import(
        '../src/models/deleted-account.js'
      );

      // A hold written before the change, still inside its old 24 hours.
      await DeletedAccount.create({
        phoneHash: hashPhone(phone),
        deletedAt: new Date(),
        reinstateAfter: new Date(Date.now() + 6 * 3_600_000),
        role: 'patient',
      });

      const { status } = await post('/auth/otp/request', { phone });

      assert.equal(status, 202);
    });

    it('can ask again once the hold has passed', async () => {
      const { DeletedAccount, hashPhone } = await import(
        '../src/models/deleted-account.js'
      );

      const expired = '+919911118888';
      await DeletedAccount.create({
        phoneHash: hashPhone(expired),
        deletedAt: new Date(Date.now() - 48 * 3_600_000),
        // Already past. Mongo's TTL sweeper runs on its own schedule, so the
        // store checks the date rather than trusting the row's absence.
        reinstateAfter: new Date(Date.now() - 3_600_000),
        role: 'patient',
      });

      const { status } = await post('/auth/otp/request', { phone: expired });

      assert.equal(status, 202);
    });
  });
});
