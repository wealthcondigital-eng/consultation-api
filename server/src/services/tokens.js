import jwt from 'jsonwebtoken';

import { config } from '../config/env.js';
import { ApiError } from '../errors.js';

/// The session token the app stores after a successful OTP check.
///
/// Self-contained on purpose: `requireAuth` verifies the signature and reads
/// the user id straight out of the claims, so an authenticated request costs
/// no database round trip of its own.

export function issueAccessToken(user) {
  return jwt.sign({ phone: user.phone, role: user.role }, config.jwt.secret, {
    algorithm: 'HS256',
    subject: user.id,
    expiresIn: `${config.jwt.ttlDays}d`,
    issuer: 'consultation-api',
  });
}

export function verifyAccessToken(token) {
  try {
    // Pinned, so a token cannot choose how it is checked.
    return jwt.verify(token, config.jwt.secret, {
      issuer: 'consultation-api',
      algorithms: ['HS256'],
    });
  } catch (error) {
    throw ApiError.unauthorized(
      error.name === 'TokenExpiredError' ? 'session_expired' : 'session_invalid',
      'Please sign in again to continue.',
    );
  }
}

/// Seconds until the token stops being accepted. The app uses this to decide
/// when to send the user back to the login screen rather than waiting for the
/// first 401.
export function accessTokenLifetimeSeconds() {
  return config.jwt.ttlDays * 24 * 60 * 60;
}
