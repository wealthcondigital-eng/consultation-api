import { createHash, createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

/// Google Play Integrity: decoding a token the app sent, and judging it.
///
/// The app asks Play for a token just before a sensitive request (login,
/// booking, payment) and sends it in `X-Integrity-Token`, with the nonce it
/// bound into the token in `X-Integrity-Nonce`. Only Google can open the
/// token, so this file sends it to `decodeIntegrityToken` under the service
/// account and reads back what Play says about the app, the install and the
/// phone.
///
/// **Log only for now.** Nothing here refuses a request; `IntegrityService`
/// records the verdict after the response has gone. Once the logs show which
/// real users fail, enforcement is a decision made on data.
///
/// Kept dependency-free (node:crypto + fetch) and mirrored in
/// `server/src/services/play-integrity.js`, which judges the login routes the
/// same way. Change both together.

export const INTEGRITY_SCOPE = 'https://www.googleapis.com/auth/playintegrity';

/// The app's package. Overridable for a debug build with its own id.
export function integrityPackageName(): string {
  return process.env.PLAY_INTEGRITY_PACKAGE?.trim() || 'consult.nesliferesearch.com';
}

/// What the app binds into the token: SHA-256 hex of `<action>:<nonce>`.
/// Must match `IntegrityBridge.kt` in the app exactly.
export function integrityRequestHash(action: string, nonce: string): string {
  return createHash('sha256').update(`${action}:${nonce}`).digest('hex');
}

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

/// `PLAY_INTEGRITY_SERVICE_ACCOUNT`, falling back to the Firebase one: the
/// Firebase project is a Google Cloud project, and linking it in Play Console
/// lets one key serve both. JSON itself or a path to it, like push.service.ts.
export function readIntegrityServiceAccount(): ServiceAccountKey | null {
  const raw = (
    process.env.PLAY_INTEGRITY_SERVICE_ACCOUNT ??
    process.env.FIREBASE_SERVICE_ACCOUNT ??
    ''
  ).trim();
  if (!raw) return null;
  const json = raw.startsWith('{') ? raw : readFileSync(raw, 'utf8');
  const parsed = JSON.parse(json) as ServiceAccountKey;
  if (!parsed.client_email || !parsed.private_key) return null;
  return {
    client_email: parsed.client_email,
    private_key: parsed.private_key.replace(/\\n/g, '\n'),
  };
}

/// Fetches and caches an OAuth access token for the Play Integrity scope.
export class GoogleAccessToken {
  private token: string | null = null;
  private expiresAt = 0;

  constructor(private readonly key: ServiceAccountKey) {}

  async get(): Promise<string> {
    if (this.token && Date.now() < this.expiresAt - 60_000) return this.token;

    const now = Math.floor(Date.now() / 1000);
    const b64 = (value: object) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
      iss: this.key.client_email,
      scope: INTEGRITY_SCOPE,
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })}`;
    const signature = createSign('RSA-SHA256')
      .update(unsigned)
      .sign(this.key.private_key)
      .toString('base64url');

    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${unsigned}.${signature}`,
      }),
    });
    const body = (await response.json()) as {
      access_token?: string;
      expires_in?: number;
      error_description?: string;
    };
    if (!response.ok || !body.access_token) {
      throw new Error(
        `Google token exchange failed (${response.status}): ${body.error_description ?? 'no detail'}`,
      );
    }
    this.token = body.access_token;
    this.expiresAt = Date.now() + (body.expires_in ?? 3600) * 1000;
    return this.token;
  }
}

/// Sends a token to Google and returns the decoded payload.
export async function decodeIntegrityToken(
  accessToken: string,
  packageName: string,
  integrityToken: string,
): Promise<IntegrityPayload> {
  const response = await fetch(
    `https://playintegrity.googleapis.com/v1/${encodeURIComponent(packageName)}:decodeIntegrityToken`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ integrityToken }),
    },
  );
  const body = (await response.json()) as {
    tokenPayloadExternal?: IntegrityPayload;
    error?: { message?: string; status?: string };
  };
  if (!response.ok || !body.tokenPayloadExternal) {
    throw new Error(
      `decodeIntegrityToken failed (${response.status} ${body.error?.status ?? ''}): ${body.error?.message ?? 'no detail'}`,
    );
  }
  return body.tokenPayloadExternal;
}

/// The parts of the decoded payload this app reads. Every field is optional
/// because Play omits what it could not determine.
export interface IntegrityPayload {
  requestDetails?: {
    requestPackageName?: string;
    requestHash?: string;
    timestampMillis?: string;
  };
  appIntegrity?: {
    appRecognitionVerdict?: string;
    versionCode?: string;
  };
  deviceIntegrity?: {
    deviceRecognitionVerdict?: string[];
    recentDeviceActivity?: { deviceActivityLevel?: string };
  };
  accountDetails?: { appLicensingVerdict?: string };
  environmentDetails?: {
    playProtectVerdict?: string;
    appAccessRiskVerdict?: { appsDetected?: string[] };
  };
}

export interface IntegrityVerdict {
  outcome: 'pass' | 'fail';
  /// Why it failed, in short codes: `wrong_package`, `request_hash_mismatch`,
  /// `stale_token`, `app_not_recognized`, `unlicensed`, `device_not_trusted`.
  reasons: string[];
  appRecognition: string | null;
  appLicensing: string | null;
  deviceRecognition: string[];
  deviceActivity: string | null;
  playProtect: string | null;
  appsDetected: string[];
  versionCode: string | null;
}

/// How old a token may be. Standard-request tokens are fetched right before
/// the call they protect, so anything older was saved and replayed.
export const MAX_TOKEN_AGE_MS = 10 * 60 * 1000;

/// Judges a decoded payload against what this request should have carried.
/// Pure, so the rules can be tested without Google.
export function judgeIntegrity(
  payload: IntegrityPayload,
  expected: { packageName: string; requestHash: string; now: number },
): IntegrityVerdict {
  const reasons: string[] = [];
  const request = payload.requestDetails ?? {};

  if (request.requestPackageName !== expected.packageName) {
    reasons.push('wrong_package');
  }
  if (request.requestHash !== expected.requestHash) {
    reasons.push('request_hash_mismatch');
  }
  const issuedAt = Number(request.timestampMillis);
  if (!Number.isFinite(issuedAt) || Math.abs(expected.now - issuedAt) > MAX_TOKEN_AGE_MS) {
    reasons.push('stale_token');
  }

  const appRecognition = payload.appIntegrity?.appRecognitionVerdict ?? null;
  if (appRecognition !== 'PLAY_RECOGNIZED') reasons.push('app_not_recognized');

  const appLicensing = payload.accountDetails?.appLicensingVerdict ?? null;
  // UNEVALUATED happens when Play could not check the account (for example no
  // Google account on the phone); it is not evidence of a pirated copy.
  if (appLicensing === 'UNLICENSED') reasons.push('unlicensed');

  const deviceRecognition = payload.deviceIntegrity?.deviceRecognitionVerdict ?? [];
  if (!deviceRecognition.includes('MEETS_DEVICE_INTEGRITY')) {
    reasons.push('device_not_trusted');
  }

  return {
    outcome: reasons.length === 0 ? 'pass' : 'fail',
    reasons,
    appRecognition,
    appLicensing,
    deviceRecognition,
    deviceActivity:
      payload.deviceIntegrity?.recentDeviceActivity?.deviceActivityLevel ?? null,
    playProtect: payload.environmentDetails?.playProtectVerdict ?? null,
    appsDetected: payload.environmentDetails?.appAccessRiskVerdict?.appsDetected ?? [],
    versionCode: payload.appIntegrity?.versionCode ?? null,
  };
}
