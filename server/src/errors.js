/// An error whose message is safe to show the user.
///
/// Anything thrown that is *not* one of these is treated as a bug and answered
/// with a generic message, so an internal detail never reaches the app.
export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    // A stable machine-readable code. The app maps a handful of these to
    // specific copy; everything else falls back to `message`.
    this.code = code;
    this.extra = extra;
  }

  static badRequest(code, message, extra) {
    return new ApiError(400, code, message, extra);
  }

  static unauthorized(code, message, extra) {
    return new ApiError(401, code, message, extra);
  }

  /// Refused, and trying again will not help until something changes. Distinct
  /// from 401, which means "sign in"; nothing the caller can sign in as would
  /// make a 403 succeed.
  static forbidden(code, message, extra) {
    return new ApiError(403, code, message, extra);
  }

  static tooManyRequests(code, message, extra) {
    return new ApiError(429, code, message, extra);
  }

  static badGateway(code, message, extra) {
    return new ApiError(502, code, message, extra);
  }
}
