import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';

import {
  UPDATE_MODES,
  type UpdateMode,
} from '@/database/schemas/app-release.schema';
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

  /// `immediate` blocks the app until it is updated; `flexible`, the
  /// default, can be put off.
  @IsOptional()
  @IsIn(UPDATE_MODES)
  updateMode?: UpdateMode;
}

class SetUpdateModeDto {
  @IsIn(UPDATE_MODES, { message: 'immediate or flexible.' })
  mode!: UpdateMode;

  /// Which release. Leave out for the newest one.
  @IsOptional()
  @IsInt()
  @Min(1)
  versionCode?: number;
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
/// | POST   | /admin/app-updates/announce | {versionCode, versionName, releaseNotes?, updateMode?}
/// | POST   | /admin/app-updates/mode     | {mode: immediate|flexible, versionCode?}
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
      dto.updateMode,
    );

    // Null means it had already gone out — said plainly rather than as an
    // error, because pressing the button twice is not a mistake worth one.
    return recipients === null
      ? { announced: false, reason: 'already_announced' }
      : { announced: true, recipients };
  }

  /// Switches a release between immediate and flexible. Takes effect the next
  /// time each app checks: on launch, on coming back to it after an hour, or
  /// at once on an update notification.
  @Post('mode')
  @RequiresDecide()
  async setMode(@Body() dto: SetUpdateModeDto) {
    const release = await this.releases.setMode(dto.mode, dto.versionCode);
    if (!release) {
      throw new NotFoundException(
        'No such release yet. Announce it first, then set its mode.',
      );
    }
    return { release };
  }
}
