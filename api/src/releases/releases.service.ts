import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import {
  AppRelease,
  type AppReleaseDoc,
} from '@/database/schemas/app-release.schema';
import { PushService } from '@/push/push.service';

import type { PlayRelease } from './play-publisher.client';

/// The newest release, as the app's update popup reads it.
export interface LatestReleaseJson {
  versionCode: number;
  versionName: string;
  releaseNotes: string;
}

/// Which app versions exist, and telling every user about a new one.
@Injectable()
export class ReleasesService {
  private readonly logger = new Logger(ReleasesService.name);

  constructor(
    @InjectModel(AppRelease.name)
    private readonly releases: Model<AppReleaseDoc>,
    private readonly push: PushService,
  ) {}

  async latest(): Promise<LatestReleaseJson | null> {
    const row = await this.releases
      .findOne()
      .sort({ versionCode: -1 })
      .lean()
      .exec();

    if (!row) return null;

    return {
      versionCode: row.versionCode,
      versionName: row.versionName,
      releaseNotes: row.releaseNotes ?? '',
    };
  }

  /// What the Play watcher calls with each completed release it sees.
  ///
  /// The very first release ever seen is recorded as a seed and announced to
  /// nobody: it was live before watching began, so everyone has already been
  /// offered it. After that, any higher version code is new, and announced.
  async onPlayRelease(release: PlayRelease): Promise<void> {
    const newest = await this.latest();

    if (!newest) {
      await this.releases
        .updateOne(
          { versionCode: release.versionCode },
          { $setOnInsert: { ...release, source: 'seed' } },
          { upsert: true },
        )
        .exec();
      this.logger.log(
        `watching Play from ${release.versionName} (${release.versionCode}); not announced`,
      );
      return;
    }

    if (release.versionCode <= newest.versionCode) return;

    await this.announce(release, 'play');
  }

  /// Records the release and notifies every device not already on it.
  ///
  /// Returns how many devices were sent to, or null when this version was
  /// already announced — by the watcher, an earlier call, or another API
  /// instance that got there first.
  async announce(
    release: PlayRelease,
    source: 'play' | 'manual',
  ): Promise<number | null> {
    // The claim. It matches only a row nobody has announced or started
    // announcing — a seed, say — and otherwise inserts one. Where a row
    // exists and is already claimed, the filter misses, the insert collides
    // on the unique version code, and this caller backs off: exactly one
    // caller ever gets past here per version.
    try {
      await this.releases
        .findOneAndUpdate(
          {
            versionCode: release.versionCode,
            announcedAt: null,
            announcingAt: null,
          },
          {
            $set: {
              versionName: release.versionName,
              releaseNotes: release.releaseNotes,
              source,
              announcingAt: new Date(),
            },
          },
          { upsert: true },
        )
        .exec();
    } catch (error) {
      if ((error as { code?: number }).code === 11000) return null;
      throw error;
    }

    const recipients = await this.push.sendAppUpdate(release);

    await this.releases
      .updateOne(
        { versionCode: release.versionCode },
        { $set: { announcedAt: new Date(), recipients } },
      )
      .exec();

    this.logger.log(
      `announced ${release.versionName} (${release.versionCode}) to ${recipients} device(s)`,
    );

    return recipients;
  }
}
