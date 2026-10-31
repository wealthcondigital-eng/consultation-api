import { ApiError } from '../errors.js';

/// E.164 is the only phone format that crosses this API's boundary.
///
/// The app already builds it (`PhoneNumber.e164`), so this is a check rather
/// than a parse — but it is the check that keeps a malformed number out of the
/// `users` unique index, where two spellings of one number would become two
/// accounts.
const E164 = /^\+[1-9]\d{7,14}$/;

export function normalisePhone(raw) {
  if (typeof raw !== 'string') {
    throw ApiError.badRequest('phone_required', 'A phone number is required.');
  }

  // Spaces and dashes are stripped so `+91 98765 43210` and `+919876543210`
  // are the same account. Everything else has to already be right.
  const phone = raw.replace(/[\s-()]/g, '');

  if (!E164.test(phone)) {
    throw ApiError.badRequest(
      'phone_invalid',
      'That phone number is not valid.',
    );
  }

  return phone;
}
