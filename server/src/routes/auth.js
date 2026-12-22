import { Router } from 'express';
import mongoose from 'mongoose';

import { ApiError } from '../errors.js';
import { requireAuth } from '../middleware/require-auth.js';
import { getStore } from '../store/index.js';
import { normalisePhone } from '../services/phone.js';
import { integrityCheck } from '../services/play-integrity.js';
import { requestOtp, verifyOtp } from '../services/otp-service.js';
import {
  accessTokenLifetimeSeconds,
  issueAccessToken,
} from '../services/tokens.js';

export const authRouter = Router();

/// Express 5 forwards a rejected promise to the error handler on its own, so
/// the handlers below are plain `async` with no try/catch of their own.

// POST /auth/otp/request  { phone: "+919876543210" }
// -> { verificationId, expiresAt, resendAfterSeconds }
//
// The response deliberately says nothing about whether the number is already
// registered: that would turn this endpoint into a way to test which numbers
// have accounts.
// Play Integrity is recorded on both login steps (log only, see
// services/play-integrity.js); the request step is the one SMS abuse would hit.
authRouter.post('/otp/request', integrityCheck('otp_request'), async (req, res) => {
  const phone = normalisePhone(req.body?.phone);
  res.locals.integrityPhone = phone;
  const result = await requestOtp(phone);

  res.status(202).json(result);
});

// POST /auth/otp/verify  { verificationId, code, role? }
// -> { token, expiresInSeconds, user, isNewUser }
authRouter.post('/otp/verify', integrityCheck('login'), async (req, res) => {
  const { verificationId, code, role } = req.body ?? {};

  if (typeof verificationId !== 'string' || !verificationId) {
    throw ApiError.badRequest(
      'verification_id_required',
      'That code has expired. Request a new one.',
    );
  }

  if (typeof code !== 'string' || !/^\d+$/.test(code)) {
    throw ApiError.badRequest('code_required', 'Enter the code we sent you.');
  }

  // Throws unless the code is right, unspent and in date. The phone number
  // comes back from the stored request rather than the request body, so the
  // account created below is the one the code was actually sent to.
  const phone = await verifyOtp(verificationId, code);
  res.locals.integrityPhone = phone;

  const users = getStore().users;
  const existing = await users.findByPhone(phone);
  const isNewUser = existing === null;

  // The journey chosen on the landing screen, recorded once at creation. A
  // returning doctor is not demoted to a patient by opening the patient flow.
  const user =
    existing ??
    (await users.create({
      phone,
      role: role === 'patient' || role === 'doctor' ? role : null,
    }));

  const signedIn = await users.recordLogin(user.id);
  if (mongoose.isValidObjectId(signedIn.id)) res.locals.integrityUserId = signedIn.id;

  res.json({
    token: issueAccessToken(signedIn),
    expiresInSeconds: accessTokenLifetimeSeconds(),
    user: signedIn,
    isNewUser,
  });
});

// GET /auth/me -> { user }
//
// Used at launch to confirm a restored token is still good before the app
// trusts it enough to skip the login screen.
authRouter.get('/me', requireAuth, async (req, res) => {
  res.json({ user: req.user });
});

// POST /auth/signout
//
// A no-op server-side: the token is stateless and the app discards it. Kept as
// an endpoint so sign-out has somewhere to go once token revocation lands.
authRouter.post('/signout', requireAuth, async (_req, res) => {
  res.status(204).end();
});
