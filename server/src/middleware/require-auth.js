import { ApiError } from '../errors.js';
import { getStore } from '../store/index.js';
import { verifyAccessToken } from '../services/tokens.js';

/// Rejects a request without a valid `Authorization: Bearer <token>` header,
/// and hangs the caller's user record off `req.user` for everything after it.
export async function requireAuth(req, _res, next) {
  try {
    const header = req.get('authorization') ?? '';
    const [scheme, token] = header.split(' ');

    if (scheme?.toLowerCase() !== 'bearer' || !token) {
      throw ApiError.unauthorized(
        'session_missing',
        'Please sign in again to continue.',
      );
    }

    const claims = verifyAccessToken(token);

    // Looked up rather than trusted from the claims: a user deleted since the
    // token was issued should stop working immediately, and the role in an
    // old token may be stale.
    const user = await getStore().users.findById(claims.sub);
    if (!user) {
      throw ApiError.unauthorized(
        'session_invalid',
        'Please sign in again to continue.',
      );
    }

    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
}
