import { ApiError } from '../errors.js';

/// The single place a thrown error becomes a response body.
///
/// Shape is always `{ error: { code, message, ... } }`, which is what the app's
/// `ApiClient` reads. Anything that is not an [ApiError] is a bug: it is logged
/// in full here and answered with a generic message, so a stack trace or a
/// Mongo error string never reaches a patient's screen.
export function errorHandler(error, _req, res, _next) {
  if (error instanceof ApiError) {
    return res.status(error.status).json({
      error: { code: error.code, message: error.message, ...error.extra },
    });
  }

  // Two spellings of a number racing to create the same account. Rare, and not
  // the caller's fault, so it reads as a retry rather than a failure.
  if (error?.code === 11000) {
    return res.status(409).json({
      error: {
        code: 'duplicate',
        message: 'That record already exists. Please try again.',
      },
    });
  }

  console.error('[api] unhandled error:', error);

  return res.status(500).json({
    error: { code: 'unexpected', message: 'Something went wrong. Try again.' },
  });
}

export function notFound(_req, res) {
  return res
    .status(404)
    .json({ error: { code: 'not_found', message: 'No such endpoint.' } });
}
