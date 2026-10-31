/// Configuration, read once at boot and validated loudly.
///
/// Same principle as `server/src/config/env.js`: a missing secret should fail at
/// startup, not at the first request, because a JWT secret that surfaces
/// mid-flow looks like a broken login rather than like what it is.

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is not set. Copy api/.env.example to api/.env and fill it in.`,
    );
  }
  return value;
}

/// `test` or `live`: which Razorpay key pair the server uses.
///
/// `RAZORPAY_MODE` when set; otherwise live only when NODE_ENV is
/// `production`. Anything unrecognised is refused at boot rather than quietly
/// guessed — guessing wrong either charges real money or takes none.
function razorpayMode(): 'test' | 'live' {
  const raw = process.env.RAZORPAY_MODE?.trim().toLowerCase();
  if (!raw) return process.env.NODE_ENV === 'production' ? 'live' : 'test';
  if (raw === 'test' || raw === 'live') return raw;
  throw new Error(`RAZORPAY_MODE must be "test" or "live", not "${raw}".`);
}

function number(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;

  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number.`);
  return value;
}

function flag(name: string): boolean {
  return (process.env[name] ?? '').toLowerCase() === 'true';
}

/// A comma-separated environment variable, blanks dropped.
function list(name: string, fallback: string[]): string[] {
  const raw = (process.env[name] ?? '').trim();
  if (!raw) return fallback;

  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export interface AppConfiguration {
  port: number;
  mongoUri: string;
  adminJwt: { secret: string; ttlHours: number; audience: string };
  appJwt: { secret: string; issuer: string };
  documents: {
    bucket: string | null;
    region: string;
    linkLifetimeSeconds: number;
  };
  sms: {
    apiKey: string;
    senderId: string;
    gatewayId: string;
    baseUrl: string;
    template: string;
    dryRun: boolean;
  };
  razorpay: {
    /// Which key pair is in use — see `razorpayMode`.
    mode: 'test' | 'live';
    /// Null when the account has not been wired up. The payment routes then
    /// refuse rather than the whole API failing to boot — every other route
    /// works without a gateway, and a platform that will not start because
    /// nobody has pasted a key yet is worse than one that cannot yet take money.
    keyId: string | null;
    keySecret: string | null;
    webhookSecret: string | null;
    apiBaseUrl: string;
    /// What the platform adds on top of the doctor's own fee, in whole rupees.
    platformFee: number;
    /// How long an unpaid order stays worth honouring, in minutes.
    orderTtlMinutes: number;
  };
  turn: {
    stunUrls: string[];
    urls: string[];
    /// Set for coturn's `use-auth-secret` scheme, which is preferred: the API
    /// mints a short-lived credential per user instead of handing out a
    /// password that lives in an APK forever.
    secret: string | null;
    username: string | null;
    credential: string | null;
    credentialTtlSeconds: number;
  };
  otp: {
    length: number;
    ttlMinutes: number;
    maxAttempts: number;
    resendCooldownSeconds: number;
    maxSendsPerWindow: number;
    sendWindowMinutes: number;
  };
}

export function configuration(): AppConfiguration {
  return {
    port: number('PORT', 4100),

    mongoUri: required('MONGODB_URI'),

    adminJwt: {
      // Deliberately its own secret, separate from the app's JWT_SECRET. Even
      // with a distinct audience claim, one compromised key should not mint
      // both a patient session and an approval-queue session.
      secret: required('ADMIN_JWT_SECRET'),
      ttlHours: number('ADMIN_JWT_TTL_HOURS', 8),
      // Checked on verify. An app token presented to an admin route must fail.
      audience: 'admin-console',
    },

    appJwt: {
      // The **app's** session secret, not this service's own. Tokens are minted
      // by server/ after the OTP check and presented here, so both processes
      // have to agree on the key — this is the one value api/.env and
      // server/.env must hold identically.
      //
      // Separate from adminJwt above, and that separation is the point: a
      // patient token cannot reach an admin route, and an admin token cannot
      // reach a patient's record, because neither verifies under the other's
      // key.
      secret: required('JWT_SECRET'),
      // Checked on verify, and matches what server/src/services/tokens.js signs.
      issuer: 'consultation-api',
    },

    documents: {
      // Null until the CTO provisions the bucket. `DocumentUrlService` falls
      // back to a development placeholder rather than pretending to work.
      bucket: process.env.DOCUMENTS_BUCKET || null,
      region: process.env.AWS_REGION ?? 'ap-south-1',
      // Long enough to read a document, short enough that a copied URL is not a
      // lasting leak of someone's registration paperwork.
      linkLifetimeSeconds: number('DOCUMENT_LINK_TTL_SECONDS', 600),
    },

    // Same variable names as `server/src/config/env.js`, so one set of SMS
    // credentials configures both services and there is no second place to
    // update when the gateway account changes.
    sms: {
      apiKey: required('SMS_API_KEY'),
      senderId: required('SMS_SENDER_ID'),
      gatewayId: process.env.SMS_GATEWAY_ID ?? '2',
      baseUrl:
        process.env.SMS_BASE_URL ??
        'https://cloud.smsindiahub.in/vendorsms/pushsms.aspx',
      // DLT rejects anything that does not match the registered template
      // character for character, so this is not something to compose in code.
      template: required('SMS_TEMPLATE'),
      // True prints the code to the log instead of spending a credit. The only
      // way to exercise the phone login without a live gateway account.
      dryRun: flag('SMS_DRY_RUN'),
    },

    // Razorpay. The key **id** is public — it ships inside the APK and
    // identifies the account to checkout. The other two are not, and the
    // difference is the whole security model here:
    //
    //   * `keySecret` signs orders and verifies the checkout HMAC. Anything
    //     holding it can charge on the account.
    //   * `webhookSecret` is what proves a POST to /payments/webhook came from
    //     Razorpay rather than from anyone who guessed the URL. Without it a
    //     stranger can mark any order paid.
    //
    // Optional rather than `required()` on purpose: a build with no gateway
    // still serves every other route, and `PaymentsService` refuses payment
    // requests with a message that says what is missing.
    // **Both key pairs live side by side in .env; `RAZORPAY_MODE` picks one.**
    //
    //   RAZORPAY_MODE=test  →  RAZORPAY_TEST_KEY_ID / RAZORPAY_TEST_KEY_SECRET
    //   RAZORPAY_MODE=live  →  RAZORPAY_LIVE_KEY_ID / RAZORPAY_LIVE_KEY_SECRET
    //
    // Unset, the mode follows NODE_ENV: `production` is live, anything else is
    // test — so a laptop never charges real money by accident. The pre-split
    // RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are still read as a last resort,
    // so an .env written before the split keeps working.
    razorpay: (() => {
      const mode = razorpayMode();
      const pick = (name: string) =>
        process.env[`RAZORPAY_${mode.toUpperCase()}_${name}`] ||
        process.env[`RAZORPAY_${name}`] ||
        null;

      return {
        mode,
        keyId: pick('KEY_ID'),
        keySecret: pick('KEY_SECRET'),
        // Test and live each have their own webhook in the dashboard; one
        // secret may serve both, or each can have its own.
        webhookSecret: pick('WEBHOOK_SECRET'),
        apiBaseUrl:
          process.env.RAZORPAY_API_BASE_URL ?? 'https://api.razorpay.com/v1',
        // No platform fee: a patient pays the doctor's fee and nothing on top.
        // (PLATFORM_FEE_RUPEES was removed on 2026-10-13.)
        platformFee: 0,
      // An order older than this was abandoned. Long enough for a patient to
      // switch to their UPI app, find it wants an update, and come back; short
      // enough that a held slot is not held all afternoon.
      orderTtlMinutes: number('RAZORPAY_ORDER_TTL_MINUTES', 20),
      };
    })(),

    // How a call finds its way between two phones.
    //
    // STUN lets a device discover its own public address, which is enough when
    // at least one side can be reached directly. TURN relays the media when
    // neither can — which is the normal case for two phones on mobile data,
    // behind carrier-grade NAT. Without a TURN server, calls work on wifi and
    // fail on mobile, and that reads as a flaky app rather than as missing
    // infrastructure.
    //
    //   TURN_URLS=turn:turn.example.com:3478,turns:turn.example.com:5349
    //   TURN_SECRET=<the coturn static-auth-secret>       # preferred
    //   TURN_USERNAME=… TURN_CREDENTIAL=…                 # or a static pair
    turn: {
      stunUrls: list('STUN_URLS', [
        'stun:stun.l.google.com:19302',
        'stun:stun1.l.google.com:19302',
      ]),
      urls: list('TURN_URLS', []),
      secret: process.env.TURN_SECRET || null,
      username: process.env.TURN_USERNAME || null,
      credential: process.env.TURN_CREDENTIAL || null,
      // Long enough to place a call and reconnect once, short enough that a
      // credential scraped off the wire is worthless by the time it is used.
      credentialTtlSeconds: number('TURN_CREDENTIAL_TTL_SECONDS', 3600),
    },

    otp: {
      length: number('OTP_LENGTH', 4),
      ttlMinutes: number('OTP_TTL_MINUTES', 10),
      maxAttempts: number('OTP_MAX_ATTEMPTS', 5),
      resendCooldownSeconds: number('OTP_RESEND_COOLDOWN_SECONDS', 30),
      maxSendsPerWindow: number('OTP_MAX_SENDS_PER_WINDOW', 5),
      sendWindowMinutes: number('OTP_SEND_WINDOW_MINUTES', 60),
    },
  };
}
