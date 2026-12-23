import { ApiError } from '../errors.js';

/// A per-IP cap on a route, counted in fixed windows and kept in memory.
///
/// The OTP service already limits codes per phone number. That stops one
/// number being flooded, but not one machine walking through thousands of
/// numbers — each request texts a stranger and costs an SMS. This is the cap
/// on the machine.
///
/// In memory because this service runs as one process; a restart forgives
/// everyone, which is acceptable for a limit measured in minutes.
export function rateLimit({ name, max, windowMs }) {
  const hits = new Map();

  // Forgets finished windows, so a scan from many addresses cannot grow the
  // map without bound.
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }, windowMs);
  sweep.unref();

  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip ?? 'unknown';
    let entry = hits.get(key);

    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }

    entry.count += 1;

    if (entry.count > max) {
      const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
      res.setHeader('Retry-After', String(retryAfter));
      console.warn(`[rate-limit] ${name}: ${key} over ${max} per ${windowMs / 60_000} min`);
      return next(
        ApiError.tooManyRequests(
          'rate_limited',
          'Too many attempts from this device. Please try again in a little while.',
        ),
      );
    }

    return next();
  };
}
