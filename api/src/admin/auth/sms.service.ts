import { Injectable, Logger, BadGatewayException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { AppConfiguration } from '@/common/configuration';

/// Delivery through SMS India Hub's `pushsms.aspx` endpoint.
///
/// A port of `server/src/services/sms-india-hub.js`, unchanged in behaviour so
/// the two services cannot drift on how a code reaches a handset.
///
/// This class is the only place the API key is read, and it lives on the server
/// precisely so the key is never compiled into the console's browser bundle.
/// Nothing here ever logs the key, the message body, or the code.
@Injectable()
export class SmsService {
  private readonly logger = new Logger(SmsService.name);

  constructor(private readonly config: ConfigService<AppConfiguration, true>) {}

  /// Sends `code` to `e164`. Resolves with the gateway's job id.
  async sendOtp(e164: string, code: string): Promise<string | null> {
    const sms = this.config.get('sms', { infer: true });

    const msisdn = toMsisdn(e164);
    const message = sms.template.replaceAll('{otp}', code);

    if (sms.dryRun) {
      // The whole point of the dry run is seeing the code without spending a
      // credit, so it is printed in full here and nowhere else.
      this.logger.warn(`DRY RUN -> ${msisdn}: ${message}`);
      return 'dry-run';
    }

    // Times out rather than holding the request open: the console is showing a
    // spinner behind this call.
    const abort = AbortSignal.timeout(15_000);

    let response: Response;
    try {
      response = await fetch(this.buildUrl(msisdn, message), { signal: abort });
    } catch (error) {
      throw new BadGatewayException({
        code: 'sms_gateway_unreachable',
        message: 'Could not reach the SMS service. Please try again.',
        cause: error instanceof Error ? error.message : String(error),
      });
    }

    const body = await response.text();

    if (!response.ok) {
      this.logger.warn(`gateway returned HTTP ${response.status}`);
      throw new BadGatewayException({
        code: 'sms_gateway_rejected',
        message: 'The SMS service rejected the request.',
      });
    }

    return this.interpretResponse(body);
  }

  private buildUrl(msisdn: string, message: string): URL {
    const sms = this.config.get('sms', { infer: true });
    const url = new URL(sms.baseUrl);

    // `URLSearchParams` percent-encodes the message body, which matters: the
    // template contains spaces and full stops, and an unencoded `&` in a future
    // template would otherwise truncate it.
    url.search = new URLSearchParams({
      APIKey: sms.apiKey,
      msisdn,
      sid: sms.senderId,
      msg: message,
      // Flash off, default coding, and the route from the dashboard URL.
      fl: '0',
      dc: '0',
      gwid: sms.gatewayId,
    }).toString();

    return url;
  }

  /// Reads the gateway's answer, which is JSON on a good day and plain text on
  /// a bad one. Returns the job id on success and throws on a rejection.
  ///
  /// The whole answer is logged, not just the job id. `ErrorCode` 000 means the
  /// gateway *accepted* the message, not that a handset received it — so when
  /// somebody reports "no OTP arrived", the only thing worth knowing is exactly
  /// what the gateway said, and a lone job id does not carry it.
  ///
  /// One field is deliberately withheld: `MessageData[].Message` is the
  /// rendered template, and the rendered template contains the code. Logging it
  /// would put every live OTP in the terminal and in whatever collects it.
  private interpretResponse(body: string): string | null {
    let parsed: {
      ErrorCode?: string;
      ErrorMessage?: string;
      JobId?: string;
      MessageData?: Array<{ Number?: string; MessageId?: string; Message?: string }>;
    };

    try {
      parsed = JSON.parse(body) as typeof parsed;
    } catch {
      // Some failures come back as bare text ("Invalid APIKey"), and those are
      // never a success.
      this.logger.warn(`gateway returned non-JSON: ${body.slice(0, 200)}`);
      throw new BadGatewayException({
        code: 'sms_gateway_rejected',
        message: 'The SMS service rejected the request.',
      });
    }

    // `000` is SMS India Hub's success code; everything else is a rejection
    // (`001` invalid key, `002` insufficient credit, and so on).
    if (parsed.ErrorCode !== '000') {
      // Logged as well as thrown: the user-facing message cannot say "your
      // account is out of credit", and without this line that diagnosis costs
      // an afternoon.
      this.logger.warn(
        `gateway rejected the send: ErrorCode=${parsed.ErrorCode} ` +
          `ErrorMessage=${parsed.ErrorMessage}`,
      );
      throw new BadGatewayException({
        code: 'sms_gateway_rejected',
        message: 'The SMS service rejected the request.',
      });
    }

    // Accepted. Everything the gateway told us, minus the message body.
    const recipients = (parsed.MessageData ?? [])
      .map((entry) => `${entry.Number ?? '?'} (id ${entry.MessageId ?? '?'})`)
      .join(', ');

    this.logger.log(
      `gateway accepted: ErrorCode=${parsed.ErrorCode} ` +
        `ErrorMessage=${parsed.ErrorMessage} JobId=${parsed.JobId}` +
        (recipients ? ` -> ${recipients}` : ''),
    );

    // Said plainly, because it is the thing that misleads people: 000 is the
    // gateway taking the message, and delivery is decided after this by DLT
    // and the operator. A message can be accepted here and never arrive.
    this.logger.log(
      'note: ErrorCode 000 means queued for delivery, not delivered. ' +
        'Check the delivery report in the SMS India Hub dashboard for the job id above.',
    );

    return parsed.JobId ?? null;
  }
}

/// SMS India Hub wants a bare national number for Indian destinations — the
/// form the working sample URL used (`msisdn=9109992291`). The rest of the
/// system speaks E.164, so the conversion happens here rather than leaking a
/// gateway quirk upwards.
export function toMsisdn(e164: string): string {
  const digits = e164.replace(/\D/g, '');

  // `+919876543210` -> `9876543210`.
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);

  return digits;
}

/// The inverse, for input arriving from the console.
///
/// A reviewer types `9109992291`, or `+91 91099 92291`, or pastes it with
/// dashes. All three name the same handset and all three must reach the same
/// administrator record, so they are normalised to one canonical E.164 string
/// before anything is looked up or counted against a rate limit.
///
/// Returns null for anything that is not a plausible Indian mobile number,
/// which the caller reports as a validation error rather than sending to.
export function toE164(input: string): string | null {
  const digits = input.replace(/\D/g, '');

  const national =
    digits.length === 10
      ? digits
      : digits.length === 12 && digits.startsWith('91')
        ? digits.slice(2)
        : digits.length === 13 && digits.startsWith('091')
          ? digits.slice(3)
          : null;

  // Indian mobile numbers start 6-9. Rejecting the rest here keeps landlines
  // and typos from costing an SMS credit apiece.
  if (!national || !/^[6-9]\d{9}$/.test(national)) return null;

  return `+91${national}`;
}
