import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Logger,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';

import {
  AppJwtGuard,
  AppUser,
  type CurrentAppUser,
} from '@/common/auth/app-jwt.guard';
import {
  CONSULTATION_MODES,
  type ConsultationMode,
} from '@/database/schemas/consultation.schema';

import { IntegrityCheck } from '@/integrity/integrity.interceptor';

import { CreateOrderDto } from './dto/create-order.dto';
import { VerifyPaymentDto } from './dto/verify-payment.dto';
import { PaymentsService } from './payments.service';
import { RazorpayClient } from './razorpay.client';

/// Paying for a consultation.
///
/// Note what is **not** on this class: `@UseGuards(AppJwtGuard)`. Three of the
/// four routes carry it individually and the webhook deliberately does not —
/// Razorpay has no session and cannot be given one. What authenticates that
/// route is the HMAC over its body, which is a stronger claim than a bearer
/// token anyway: a token proves someone is signed in, the signature proves the
/// request came from an account holding the webhook secret.
///
/// Putting the guard on the class and exempting the webhook would work equally
/// well right up until somebody removes the exemption to "tidy it up", at which
/// point every payment silently stops being confirmed and the only symptom is
/// bookings that never arrive.
@Controller('payments')
export class PaymentsController {
  private readonly logger = new Logger(PaymentsController.name);

  constructor(
    private readonly payments: PaymentsService,
    private readonly razorpay: RazorpayClient,
  ) {}

  /// `GET /payments/quote?doctorId=…&mode=video` — what this will cost.
  ///
  /// Priced by the server so the breakdown on the payment screen and the amount
  /// on the order come from one place. The app previously added a hard-coded
  /// fifty-rupee platform fee to a figure out of a doctor listing, which meant
  /// the two could disagree and nothing would notice.
  @Get('quote')
  @UseGuards(AppJwtGuard)
  async quote(
    @Query('doctorId') doctorId: string,
    @Query('mode') mode: string,
  ) {
    if (!isMode(mode)) {
      throw new BadRequestException({
        code: 'invalid_mode',
        message: 'Choose a video or an audio consultation.',
      });
    }

    const quote = await this.payments.quote(doctorId, mode);
    return {
      quote: {
        ...quote,
        // Served alongside the price so the app can open checkout without
        // shipping a key at all, and so rotating one needs no release.
        keyId: this.razorpay.keyId,
        isTestMode: this.razorpay.isTestMode,
      },
    };
  }

  /// `POST /payments/order` — price it and create the Razorpay order.
  ///
  /// Called immediately before checkout opens. The `order_id` it returns is
  /// what makes the amount unforgeable: with one, Razorpay ignores whatever
  /// figure the handset passes to the SDK.
  @Post('order')
  @UseGuards(AppJwtGuard)
  @IntegrityCheck('payment_order')
  async order(@AppUser() user: CurrentAppUser, @Body() dto: CreateOrderDto) {
    const order = await this.payments.createOrder(user, dto);
    return { order };
  }

  /// `POST /payments/verify` — confirm what the app says just happened.
  ///
  /// Until this passes, a success callback is a message from a client, and a
  /// client can say anything.
  @Post('verify')
  @UseGuards(AppJwtGuard)
  @IntegrityCheck('payment_verify')
  async verify(@AppUser() user: CurrentAppUser, @Body() dto: VerifyPaymentDto) {
    const payment = await this.payments.verify(user, dto);
    return { payment };
  }

  /// `POST /payments/webhook` — Razorpay telling the server directly.
  ///
  /// Unauthenticated by session and authenticated by signature. Register it at
  /// Dashboard → Account & Settings → Webhooks against
  /// `https://api.nesliferesearch.com/payments/webhook`, for the events
  /// `payment.captured`, `payment.failed`, `order.paid` and `refund.processed`.
  ///
  /// **Always answers 200 once the signature has verified**, even for an event
  /// it does nothing with. A non-2xx makes Razorpay retry with backoff and
  /// eventually disable the endpoint for failing too often — so an event this
  /// service has no opinion about must not be reported as a failure. A bad
  /// signature is the one exception, and it gets a 400: that is not Razorpay.
  @Post('webhook')
  @HttpCode(200)
  async webhook(@Req() request: RawBodyRequest<Request>) {
    const signature = request.header('x-razorpay-signature') ?? '';
    const raw = request.rawBody;

    if (!raw) {
      // `rawBody: true` missing from the bootstrap in main.ts. Fatal for this
      // route and invisible everywhere else, so it says so plainly.
      this.logger.error(
        'Webhook received with no raw body - NestFactory needs { rawBody: true }.',
      );
      throw new BadRequestException({ code: 'raw_body_missing' });
    }

    if (!this.razorpay.verifyWebhookSignature(raw, signature)) {
      this.logger.error(
        'Webhook signature did not verify. Either RAZORPAY_WEBHOOK_SECRET does ' +
          'not match the dashboard, or this request was not from Razorpay.',
      );
      throw new BadRequestException({ code: 'invalid_signature' });
    }

    const body = JSON.parse(raw.toString('utf8')) as {
      event?: string;
      payload?: unknown;
    };

    await this.payments.applyWebhook({
      // Razorpay's own id for the delivery, used to make a retry a no-op.
      id: request.header('x-razorpay-event-id') ?? '',
      name: body.event ?? '',
      payload: body.payload,
    });

    return { ok: true };
  }
}

function isMode(value: string): value is ConsultationMode {
  return (CONSULTATION_MODES as readonly string[]).includes(value);
}
