import { createHash, createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import mongoose from 'mongoose';

import { IntegrityCheck } from '../models/integrity-check.js';
import { hashPhone } from '../models/deleted-account.js';

/// Google Play Integrity for the login routes: log only, never blocks.
///
/// A copy of `api/src/integrity/play-integrity.ts` (same token decode, same
/// judging rules, same `integrity_checks` rows), because this service has no
/// shared code with the API. Change both together. The full explanation of the
/// flow lives in that file.

const SCOPE = 'https://www.googleapis.com/auth/playintegrity';
const MAX_TOKEN_AGE_MS = 10 * 60 * 1000;

export function integrityPackageName() {
  return process.env.PLAY_INTEGRITY_PACKAGE?.trim() || 'consult.nesliferesearch.com';
}

/// SHA-256 hex of `<action>:<nonce>`; must match the app's IntegrityBridge.kt.
export function integrityRequestHash(action, nonce) {
  return createHash('sha256').update(`${action}:${nonce}`).digest('hex');
}

function readServiceAccount() {
  const raw = (
    process.env.PLAY_INTEGRITY_SERVICE_ACCOUNT ??
    process.env.FIREBASE_SERVICE_ACCOUNT ??
    ''
  ).trim();
  if (!raw) return null;
  const parsed = JSON.parse(raw.startsWith('{') ? raw : readFileSync(raw, 'utf8'));
  if (!parsed.client_email || !parsed.private_key) return null;
  return {
    clientEmail: parsed.client_email,
    privateKey: parsed.private_key.replace(/\\n/g, '\n'),
  };
}

let key;
let accessToken = null;
let accessTokenExpiresAt = 0;

function serviceAccount() {
  if (key === undefined) {
    try {
      key = readServiceAccount();
    } catch (error) {
      console.error(`[integrity] key could not be read: ${error}`);
      key = null;
    }
    if (!key) {
      console.warn(
        '[integrity] No PLAY_INTEGRITY_SERVICE_ACCOUNT or FIREBASE_SERVICE_ACCOUNT: ' +
          'tokens will be recorded as errors, not checked.',
      );
    }
  }
  return key;
}

async function googleAccessToken(account) {
  if (accessToken && Date.now() < accessTokenExpiresAt - 60_000) return accessToken;

  const now = Math.floor(Date.now() / 1000);
  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: account.clientEmail,
    scope: SCOPE,
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  })}`;
  const signature = createSign('RSA-SHA256')
    .update(unsigned)
    .sign(account.privateKey)
    .toString('base64url');

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${signature}`,
    }),
  });
  const body = await response.json();
  if (!response.ok || !body.access_token) {
    throw new Error(
      `Google token exchange failed (${response.status}): ${body.error_description ?? 'no detail'}`,
    );
  }
  accessToken = body.access_token;
  accessTokenExpiresAt = Date.now() + (body.expires_in ?? 3600) * 1000;
  return accessToken;
}

async function decode(token, packageName, integrityToken) {
  const response = await fetch(
    `https://playintegrity.googleapis.com/v1/${encodeURIComponent(packageName)}:decodeIntegrityToken`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ integrityToken }),
    },
  );
  const body = await response.json();
  if (!response.ok || !body.tokenPayloadExternal) {
    throw new Error(
      `decodeIntegrityToken failed (${response.status} ${body.error?.status ?? ''}): ${body.error?.message ?? 'no detail'}`,
    );
  }
  return body.tokenPayloadExternal;
}

/// Same rules as `judgeIntegrity` in the API.
export function judgeIntegrity(payload, { packageName, requestHash, now }) {
  const reasons = [];
  const request = payload.requestDetails ?? {};

  if (request.requestPackageName !== packageName) reasons.push('wrong_package');
  if (request.requestHash !== requestHash) reasons.push('request_hash_mismatch');
  const issuedAt = Number(request.timestampMillis);
  if (!Number.isFinite(issuedAt) || Math.abs(now - issuedAt) > MAX_TOKEN_AGE_MS) {
    reasons.push('stale_token');
  }

  const appRecognition = payload.appIntegrity?.appRecognitionVerdict ?? null;
  if (appRecognition !== 'PLAY_RECOGNIZED') reasons.push('app_not_recognized');

  const appLicensing = payload.accountDetails?.appLicensingVerdict ?? null;
  if (appLicensing === 'UNLICENSED') reasons.push('unlicensed');

  const deviceRecognition = payload.deviceIntegrity?.deviceRecognitionVerdict ?? [];
  if (!deviceRecognition.includes('MEETS_DEVICE_INTEGRITY')) reasons.push('device_not_trusted');

  return {
    outcome: reasons.length === 0 ? 'pass' : 'fail',
    reasons,
    appRecognition,
    appLicensing,
    deviceRecognition,
    deviceActivity: payload.deviceIntegrity?.recentDeviceActivity?.deviceActivityLevel ?? null,
    playProtect: payload.environmentDetails?.playProtectVerdict ?? null,
    appsDetected: payload.environmentDetails?.appAccessRiskVerdict?.appsDetected ?? [],
    versionCode: payload.appIntegrity?.versionCode ?? null,
  };
}

async function judge(action, token, nonce) {
  if (!token) return { outcome: 'missing', reasons: [] };
  const account = serviceAccount();
  if (!account) return { outcome: 'error', reasons: ['not_configured'] };
  try {
    const packageName = integrityPackageName();
    const payload = await decode(await googleAccessToken(account), packageName, token);
    return judgeIntegrity(payload, {
      packageName,
      requestHash: integrityRequestHash(action, nonce ?? ''),
      now: Date.now(),
    });
  } catch (error) {
    return { outcome: 'error', reasons: [String(error?.message ?? error).slice(0, 300)] };
  }
}

/// Express middleware: records a check for `action` once the response is sent.
/// The phone is read from `res.locals.integrityPhone` (set by the route) and
/// stored only as a hash.
export function integrityCheck(action) {
  return (req, res, next) => {
    const header = (name) => req.get(name)?.trim() || null;
    const token = header('x-integrity-token');
    const nonce = header('x-integrity-nonce');
    const clientError = header('x-integrity-error')?.slice(0, 120) ?? null;

    res.once('finish', () => {
      void (async () => {
        try {
          const row = await judge(action, token, nonce);
          const phone = res.locals.integrityPhone;
          if (row.outcome !== 'pass') {
            console.log(
              `[integrity] ${action} ${row.outcome} ${row.reasons.join(',') || clientError || ''}`,
            );
          }
          // Only with a database; the in-memory store has nowhere to keep it.
          if (mongoose.connection.readyState === 1) {
            await IntegrityCheck.create({
              action,
              userId: res.locals.integrityUserId ?? null,
              phoneHash: phone ? hashPhone(phone) : null,
              clientError,
              status: res.statusCode,
              ...row,
            });
          }
        } catch (error) {
          console.error(`[integrity] could not record check: ${error}`);
        }
      })();
    });
    next();
  };
}
