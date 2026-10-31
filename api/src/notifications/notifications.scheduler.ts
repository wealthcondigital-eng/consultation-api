import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';

import { NotificationsService } from './notifications.service';

/// What turns "due at 08:45" into a phone that buzzes at 08:45.
///
/// A plain interval rather than `@nestjs/schedule`. The dependency would buy
/// cron expressions this has no use for — there is one job and it runs on a
/// fixed period — and it is one more package to install on a server that is
/// deployed from a tarball.
///
/// **Being late is the only failure mode that matters**, and the design keeps
/// it bounded. Every reminder is a row with a time on it, written when the
/// booking was made; this only decides how soon after that time the row is
/// noticed. A restart, a redeploy or a crash loses nothing — whatever came due
/// while the process was gone is still sitting there unclaimed when it comes
/// back, and goes out on the next tick.
@Injectable()
export class NotificationsScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationsScheduler.name);

  constructor(private readonly notifications: NotificationsService) {}

  /// Twenty seconds. The tightest deadline in the set is the two-minute alert,
  /// and this is what decides how much of those two minutes is spent waiting
  /// for a sweep — at twenty seconds, worst case the alert lands at 1:40 to go
  /// rather than 2:00, which nobody notices. A minute would put it at 1:00,
  /// which they would.
  private static readonly everyMs = 20_000;

  private timer: NodeJS.Timeout | null = null;

  /// Guards against a sweep that outlasts its own interval — a slow Firebase
  /// call and a backlog of rows would otherwise start a second sweep on top of
  /// the first. The claim in `deliverDue` already makes that harmless, but two
  /// overlapping sweeps are still two sets of reads for one set of sends.
  private running = false;

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), NotificationsScheduler.everyMs);

    // Does not hold the process open by itself. Without this, a `SIGTERM`
    // during a deploy would be waited out by an interval that never ends.
    this.timer.unref();

    this.logger.log(
      `appointment reminders sweeping every ${NotificationsScheduler.everyMs / 1000}s`,
    );

    // One immediately, so a restart delivers whatever came due during it
    // instead of waiting out a first full interval.
    void this.tick();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      const sent = await this.notifications.deliverDue();
      if (sent > 0) this.logger.log(`${sent} appointment push(es) sent`);
    } catch (error) {
      // Swallowed on purpose. An unhandled rejection out of a `setInterval`
      // callback takes the whole API down in Node 18+, and a Mongo blip during
      // one sweep must not be the thing that stops consultations working.
      this.logger.warn(`reminder sweep failed: ${String(error)}`);
    } finally {
      this.running = false;
    }
  }
}
