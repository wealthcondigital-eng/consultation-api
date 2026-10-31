import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';

import { PlayPublisherClient } from './play-publisher.client';
import { ReleasesService } from './releases.service';

/// Notices a new version going live on Google Play and has every user told.
///
/// Play has no "release published" callback to subscribe to, so this asks:
/// every half hour, read the production track, and hand the newest completed
/// release to [ReleasesService]. A plain interval for the same reasons as the
/// reminder sweeper.
///
/// **Off unless it can work.** With no credential, or with the API refusing
/// (not enabled, account not invited in Play Console), it logs why once and
/// carries on — the manual announce in the admin API still works either way.
@Injectable()
export class ReleaseWatcher implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReleaseWatcher.name);

  constructor(private readonly releases: ReleasesService) {}

  private static readonly everyMs = 30 * 60_000;

  private timer: NodeJS.Timeout | null = null;
  private client: PlayPublisherClient | null = null;
  private running = false;

  /// The last failure logged, so a misconfiguration is one log line rather
  /// than one every half hour forever.
  private lastError = '';

  onModuleInit(): void {
    if (process.env.PLAY_RELEASE_WATCH === 'off') {
      this.logger.log('Play release watching is off (PLAY_RELEASE_WATCH=off)');
      return;
    }

    const credential =
      process.env.PLAY_SERVICE_ACCOUNT?.trim() ||
      process.env.FIREBASE_SERVICE_ACCOUNT?.trim();

    if (!credential) {
      this.logger.warn('no service account for Play — release watching is off');
      return;
    }

    const packageName =
      process.env.PLAY_PACKAGE_NAME?.trim() || 'consult.nesliferesearch.com';

    this.client = new PlayPublisherClient(packageName, credential);
    this.timer = setInterval(() => void this.tick(), ReleaseWatcher.everyMs);
    this.timer.unref();

    this.logger.log(
      `watching Play production for ${packageName} every ${ReleaseWatcher.everyMs / 60_000} min`,
    );

    // A minute after boot rather than at once: a deploy restarts the process,
    // and the first read should not race the database connection.
    setTimeout(() => void this.tick(), 60_000).unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.running || !this.client) return;
    this.running = true;

    try {
      const release = await this.client.latestCompleted();
      if (release) await this.releases.onPlayRelease(release);
      this.lastError = '';
    } catch (error) {
      // Swallowed: an unhandled rejection out of an interval takes the API
      // down, and a Play outage must not be what stops consultations.
      const message = String(error);
      if (message !== this.lastError) {
        this.logger.warn(`Play release check failed: ${message}`);
        this.lastError = message;
      }
    } finally {
      this.running = false;
    }
  }
}
