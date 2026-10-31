import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';

import { PaymentsService } from './payments.service';

/// Gives back money that was taken for a consultation that was never filed.
///
/// The same plain interval `NotificationsScheduler` uses, for the same reasons:
/// one job on a fixed period, no need for cron, and no extra package on a
/// server deployed from a tarball.
///
/// Every five minutes is plenty. The threshold it acts on is half an hour —
/// see `PaymentsService.unattachedRefundAfterMs` — so the sweep's own period
/// decides only whether a stranded patient is refunded at thirty minutes or at
/// thirty-five, and nobody can tell the difference.
@Injectable()
export class PaymentsSweeper implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PaymentsSweeper.name);

  constructor(private readonly payments: PaymentsService) {}

  private static readonly everyMs = 5 * 60_000;

  private timer: NodeJS.Timeout | null = null;

  /// A sweep that outlives its interval — a slow Razorpay — must not start a
  /// second one on top. The claim in `claimAndRefund` already makes that
  /// harmless, but two sweeps are still twice the calls to Razorpay.
  private running = false;

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), PaymentsSweeper.everyMs);

    // Does not hold the process open, or a deploy's SIGTERM would be waited
    // out by an interval that never ends.
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      const refunded = await this.payments.refundUnattached();
      if (refunded > 0) {
        this.logger.log(`${refunded} stranded payment(s) refunded`);
      }
    } catch (error) {
      // Swallowed. An unhandled rejection out of an interval takes the whole
      // API down in Node 18+, and a Razorpay blip must not stop consultations.
      this.logger.warn(`refund sweep failed: ${String(error)}`);
    } finally {
      this.running = false;
    }
  }
}
