import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'node:crypto';

import type { AppConfiguration } from '@/common/configuration';

/// The subset of Razorpay's REST API this platform uses.
///
/// Written against `fetch` rather than pulling in the `razorpay` npm package,
/// and that is a trade rather than an oversight. The package is a thin wrapper
/// over these same few calls, ships its own promise conventions and its own
/// error shapes, and would still leave the signature verification — the only
/// part that actually protects anything — to be written by hand. Three
/// endpoints and two HMACs is less code than adapting a dependency to this
/// codebase's error filter.
///
/// **Nothing here trusts the client.** Amounts arrive from the service, which
/// computes them from the doctor's own record; this class only speaks HTTP.

export interface RazorpayOrder {
  id: string;
  amount: number;
  currency: string;
  status: string;
  receipt: string | null;
}

export interface RazorpayPayment {
  id: string;
  order_id: string | null;
  amount: number;
  currency: string;
  status: string;
  method: string | null;
  error_description: string | null;
}

@Injectable()
export class RazorpayClient {
  private readonly logger = new Logger(RazorpayClient.name);

  constructor(private readonly config: ConfigService<AppConfiguration, true>) {}

  /// False when no key pair is configured. Checked by the service so a build
  /// with no gateway answers "payments are not set up" rather than throwing a
  /// null dereference at whoever tapped Pay.
  get isConfigured(): boolean {
    return Boolean(this.keyId && this.keySecret);
  }

  get keyId(): string | null {
    return this.config.get('razorpay.keyId', { infer: true });
  }

  private get keySecret(): string | null {
    return this.config.get('razorpay.keySecret', { infer: true });
  }

  private get webhookSecret(): string | null {
    return this.config.get('razorpay.webhookSecret', { infer: true });
  }

  /// True for a `rzp_test_...` key. Carried to the app so the payment screen can
  /// say out loud that no money will move — a test key mistaken for a live one
  /// is how a launch goes out taking no payments and nobody notices for a day.
  get isTestMode(): boolean {
    return (this.keyId ?? '').startsWith('rzp_test');
  }

  /// Creates the order the app's checkout is opened against.
  ///
  /// The order is what fixes the amount. Once it exists, the figure the handset
  /// passes to the SDK is ignored by Razorpay — which is the reason this
  /// exists: without an order, checkout is opened with whatever amount the
  /// client asked for, and a patched build asks for one rupee.
  async createOrder(input: {
    amountPaise: number;
    receipt: string;
    notes: Record<string, string>;
  }): Promise<RazorpayOrder> {
    return this.send<RazorpayOrder>('POST', '/orders', {
      amount: input.amountPaise,
      currency: 'INR',
      receipt: input.receipt,
      // Echoed back on every webhook about this order, which is what lets a
      // notification arriving hours later be tied to a patient and a doctor
      // without a second lookup.
      notes: input.notes,
      // Capture as soon as the payment is authorised rather than holding it for
      // a manual step. A consultation starts immediately, and an authorised but
      // uncaptured payment would put a patient in a call whose money we have
      // not actually taken.
      payment_capture: 1,
    });
  }

  async fetchPayment(paymentId: string): Promise<RazorpayPayment> {
    return this.send<RazorpayPayment>('GET', `/payments/${paymentId}`);
  }

  /// Gives money back. Amount omitted refunds the lot.
  async refund(
    paymentId: string,
    amountPaise?: number,
  ): Promise<{ id: string; amount: number; status: string }> {
    return this.send('POST', `/payments/${paymentId}/refund`, {
      ...(amountPaise === undefined ? {} : { amount: amountPaise }),
      speed: 'normal',
    });
  }

  /// Checks the HMAC checkout handed back to the app.
  ///
  /// `HMAC_SHA256(order_id + "|" + payment_id, key_secret)`. This is the step
  /// that turns a message from a handset into evidence: the app reports a
  /// payment id and a signature, and only the key secret — which lives here and
  /// nowhere near the APK — can produce a signature that matches. A patched
  /// build can claim anything; it cannot forge this.
  verifyCheckoutSignature(input: {
    orderId: string;
    paymentId: string;
    signature: string;
  }): boolean {
    const secret = this.keySecret;
    if (!secret) return false;

    const expected = createHmac('sha256', secret)
      .update(`${input.orderId}|${input.paymentId}`)
      .digest('hex');

    return safeEquals(expected, input.signature);
  }

  /// Checks the HMAC on a webhook delivery.
  ///
  /// Computed over the **raw request body**, byte for byte. Re-serialising the
  /// parsed JSON does not work, and fails in a way that looks exactly like a
  /// wrong secret: key order, unicode escaping and number formatting all
  /// survive Razorpay's serialiser and not Node's. `main.ts` keeps the raw
  /// buffer around for this one route.
  verifyWebhookSignature(rawBody: Buffer | string, signature: string): boolean {
    const secret = this.webhookSecret;
    if (!secret) {
      // Refusing beats accepting. An unset secret on a reachable endpoint is an
      // endpoint anybody can post "this order is paid" to.
      this.logger.error(
        'RAZORPAY_WEBHOOK_SECRET is not set - every webhook will be rejected.',
      );
      return false;
    }

    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');

    return safeEquals(expected, signature);
  }

  private async send<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const keyId = this.keyId;
    const keySecret = this.keySecret;

    if (!keyId || !keySecret) {
      throw new ServiceUnavailableException({
        code: 'payments_not_configured',
        message: 'Payments are not available right now. Please try again later.',
      });
    }

    const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    const base = this.config.get('razorpay.apiBaseUrl', { infer: true });

    let response: Response;
    try {
      response = await fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Basic ${auth}`,
          'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        // Razorpay normally answers well inside a second. Much longer than this
        // would outlast the app's own 20s timeout, leaving a patient watching a
        // spinner for a request their handset has already given up on.
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      this.logger.error(
        `Razorpay ${method} ${path} did not answer: ${String(error)}`,
      );
      throw new ServiceUnavailableException({
        code: 'gateway_unreachable',
        message: 'Could not reach the payment gateway. Please try again.',
      });
    }

    const text = await response.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }

    if (!response.ok) {
      // Logged in full, reported vaguely. Razorpay's own messages name the
      // account and the key and are written for whoever integrated it, not for
      // a patient halfway through booking a consultation.
      this.logger.error(
        `Razorpay ${method} ${path} -> ${response.status}: ${text.slice(0, 500)}`,
      );
      throw new ServiceUnavailableException({
        code: 'gateway_refused',
        message: 'Payment could not be started. Please try again.',
      });
    }

    return json as T;
  }
}

/// Constant-time comparison, so how many leading characters matched is not
/// readable off how long the answer took. Close to free, and the alternative is
/// a signature check that leaks the signature one byte at a time.
function safeEquals(expected: string, actual: string): boolean {
  if (typeof actual !== 'string' || actual.length !== expected.length) {
    return false;
  }
  try {
    return timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
  } catch {
    return false;
  }
}
