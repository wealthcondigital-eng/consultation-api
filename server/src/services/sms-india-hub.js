import { config } from '../config/env.js';
import { ApiError } from '../errors.js';

/// Delivery through SMS India Hub's `pushsms.aspx` endpoint.
///
/// This module is the only place the API key is used, and it lives on the
/// server precisely so the key is never compiled into the app.

/// SMS India Hub wants a bare national number for Indian destinations — the
/// form the working sample URL used (`msisdn=9109992291`). The rest of the
/// system speaks E.164, so the conversion happens here rather than leaking a
/// gateway quirk upwards.
export function toMsisdn(e164) {
  const digits = e164.replace(/\D/g, '');

  // `+919876543210` -> `9876543210`.
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);

  return digits;
}

function buildUrl(msisdn, message) {
  const url = new URL(config.sms.baseUrl);

  // `URLSearchParams` percent-encodes the message body, which matters: the
  // template contains spaces and full stops, and an unencoded `&` in a future
  // template would otherwise truncate it.
  url.search = new URLSearchParams({
    APIKey: config.sms.apiKey,
    msisdn,
    sid: config.sms.senderId,
    msg: message,
    // Flash off, default coding, and the route from the dashboard URL.
    fl: '0',
    dc: '0',
    gwid: config.sms.gatewayId,
  }).toString();

  return url;
}

/// The message the operator approved, with the code substituted.
///
/// DLT rejects anything that does not match the registered template character
/// for character, so the only variable part is `{otp}`.
export function renderMessage(code) {
  return config.sms.template.replaceAll('{otp}', code);
}

/// Reads the gateway's answer, which is JSON on a good day and plain text on a
/// bad one. Returns the job id on success and throws on a rejection.
function interpretResponse(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    // Some failures come back as bare text ("Invalid APIKey"), and those are
    // never a success.
    throw ApiError.badGateway(
      'sms_gateway_rejected',
      'The SMS service rejected the request.',
      { gatewayResponse: body.slice(0, 300) },
    );
  }

  // `000` is SMS India Hub's success code; everything else is a rejection
  // (`001` invalid key, `002` insufficient credit, and so on).
  if (parsed.ErrorCode !== '000') {
    // Logged as well as thrown: the user-facing message cannot say "your
    // account is out of credit", and without this line that diagnosis costs an
    // afternoon.
    console.warn(
      `[sms] gateway rejected the send: ErrorCode=${parsed.ErrorCode} ` +
        `ErrorMessage=${parsed.ErrorMessage}`,
    );
    throw ApiError.badGateway(
      'sms_gateway_rejected',
      'The SMS service rejected the request.',
      { errorCode: parsed.ErrorCode, errorMessage: parsed.ErrorMessage },
    );
  }

  return parsed.JobId ?? null;
}

/// Sends `code` to `e164`. Resolves with the gateway's job id.
export async function sendOtpSms(e164, code) {
  const msisdn = toMsisdn(e164);
  const message = renderMessage(code);

  if (config.sms.dryRun) {
    // The whole point of the dry run is seeing the code without spending a
    // credit, so it is printed in full here and nowhere else.
    console.log(`[sms] DRY RUN -> ${msisdn}: ${message}`);
    return 'dry-run';
  }

  // Times out rather than holding the request open: the app is showing a
  // spinner behind this call.
  const abort = AbortSignal.timeout(15000);

  let response;
  try {
    response = await fetch(buildUrl(msisdn, message), { signal: abort });
  } catch (error) {
    throw ApiError.badGateway(
      'sms_gateway_unreachable',
      'Could not reach the SMS service. Please try again.',
      { cause: error.message },
    );
  }

  const body = await response.text();

  if (!response.ok) {
    throw ApiError.badGateway(
      'sms_gateway_rejected',
      'The SMS service rejected the request.',
      { status: response.status, gatewayResponse: body.slice(0, 300) },
    );
  }

  const jobId = interpretResponse(body);
  console.log(`[sms] sent to ${msisdn} (job ${jobId})`);
  return jobId;
}
