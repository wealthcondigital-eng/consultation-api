import 'dotenv/config';

/// Reads an environment variable, failing loudly at boot rather than at the
/// first request. A missing JWT secret that surfaces mid-flow looks like a
/// broken login; here it looks like what it is.
function required(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is not set. Copy server/.env.example to server/.env and fill it in.`,
    );
  }
  return value;
}

/// `OTP_REVIEW_ACCOUNTS=+911234567890:4821,+911234567891:4821`
///
/// The demo logins handed to Google Play's reviewers, who cannot receive an
/// SMS on a number of ours. Each listed number signs in with its fixed code,
/// is never texted and is not rate-limited; every other number is untouched.
///
/// Use numbers no real phone can have — Indian mobiles never start with 1, so
/// `+91 1xxxxxxxxx` cannot lock a real person out of their own account. A bad
/// entry fails the boot rather than silently not working on review day.
function reviewAccounts(raw, codeLength) {
  const accounts = new Map();
  if (!raw) return accounts;

  for (const entry of raw.split(',').map((part) => part.trim()).filter(Boolean)) {
    const [phone, code] = entry.split(':').map((part) => part.trim());
    if (!/^\+[1-9]\d{7,14}$/.test(phone ?? '') || !new RegExp(`^\\d{${codeLength}}$`).test(code ?? '')) {
      throw new Error(
        `OTP_REVIEW_ACCOUNTS entry "${entry}" must be +<number>:<${codeLength}-digit code>.`,
      );
    }
    accounts.set(phone, code);
  }
  return accounts;
}

function number(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;

  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number.`);
  return value;
}

function flag(name, fallback = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw.toLowerCase() === 'true';
}

/// Where users and codes are kept: `memory` while the login flow is being
/// brought up, `mongo` once a database is available.
///
/// Both satisfy the same interface (`src/store/`), so this is the only line
/// that has to change — nothing in the routes or the OTP service knows which
/// one it is talking to.
function storage() {
  const value = (process.env.STORAGE ?? 'memory').toLowerCase();

  if (value !== 'memory' && value !== 'mongo') {
    throw new Error(`STORAGE must be "memory" or "mongo", not "${value}".`);
  }
  if (value === 'mongo' && !process.env.MONGODB_URI) {
    throw new Error('STORAGE=mongo needs MONGODB_URI to be set.');
  }

  return value;
}

export const config = {
  port: number('PORT', 4000),

  storage: storage(),

  // Only read when `storage` is `mongo`; empty is fine otherwise.
  mongoUri: process.env.MONGODB_URI ?? '',

  jwt: {
    secret: required('JWT_SECRET'),
    ttlDays: number('JWT_TTL_DAYS', 30),
  },

  sms: {
    apiKey: required('SMS_API_KEY'),
    senderId: required('SMS_SENDER_ID'),
    gatewayId: process.env.SMS_GATEWAY_ID ?? '2',
    baseUrl:
      process.env.SMS_BASE_URL ??
      'https://cloud.smsindiahub.in/vendorsms/pushsms.aspx',
    template: required('SMS_TEMPLATE'),
    dryRun: flag('SMS_DRY_RUN'),
  },

  otp: {
    /// Store-review accounts: numbers that sign in with a fixed code and are
    /// never texted. See [reviewAccounts].
    reviewAccounts: reviewAccounts(
      process.env.OTP_REVIEW_ACCOUNTS,
      number('OTP_LENGTH', 4),
    ),
    length: number('OTP_LENGTH', 4),
    ttlMinutes: number('OTP_TTL_MINUTES', 10),
    maxAttempts: number('OTP_MAX_ATTEMPTS', 5),
    resendCooldownSeconds: number('OTP_RESEND_COOLDOWN_SECONDS', 30),
    maxSendsPerWindow: number('OTP_MAX_SENDS_PER_WINDOW', 5),
    sendWindowMinutes: number('OTP_SEND_WINDOW_MINUTES', 60),
    /// Per device (IP address), per 15 minutes, across all numbers.
    ipRequestsPerWindow: number('OTP_IP_REQUESTS_PER_WINDOW', 20),
    ipVerifiesPerWindow: number('OTP_IP_VERIFIES_PER_WINDOW', 40),
  },
};
