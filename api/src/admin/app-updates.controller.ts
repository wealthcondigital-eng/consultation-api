import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';

import { ReleasesService } from '@/releases/releases.service';

import { AdminJwtGuard, RequiresDecide } from './auth/admin-jwt.guard';

class AnnounceReleaseDto {
  /// The build number from pubspec — the `17` in `1.0.17+17`.
  @IsInt()
  @Min(1)
  versionCode!: number;

  @IsString()
  @IsNotEmpty()
  @Matches(/^\d+(\.\d+){1,3}$/, { message: 'A version like 1.0.17.' })
  versionName!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  releaseNotes?: string;
}

/// Telling users about a new version by hand.
///
/// The Play watcher does this by itself once it can read the Play Console.
/// This is for before that is set up, or for a release it missed. Send it only
/// once the release is at 100% on Play — before that, Play will not offer the
/// update to most of the phones that get the notification.
///
/// | Method | Path                        |
/// | ------ | --------------------------- |
/// | GET    | /admin/app-updates/latest   |
/// | POST   | /admin/app-updates/announce | {versionCode, versionName, releaseNotes?}
@Controller('admin/app-updates')
@UseGuards(AdminJwtGuard)
export class AppUpdatesController {
  constructor(private readonly releases: ReleasesService) {}

  @Get('latest')
  async latest() {
    return { release: await this.releases.latest() };
  }

  @Post('announce')
  @RequiresDecide()
  async announce(@Body() dto: AnnounceReleaseDto) {
    const recipients = await this.releases.announce(
      {
        versionCode: dto.versionCode,
        versionName: dto.versionName,
        releaseNotes: dto.releaseNotes?.trim() ?? '',
      },
      'manual',
    );

    // Null means it had already gone out — said plainly rather than as an
    // error, because pressing the button twice is not a mistake worth one.
    return recipients === null
      ? { announced: false, reason: 'already_announced' }
      : { announced: true, recipients };
  }
}
