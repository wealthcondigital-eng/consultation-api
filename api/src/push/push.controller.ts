import { Body, Controller, Delete, Param, Post, UseGuards } from '@nestjs/common';

import { AppJwtGuard, AppUser } from '@/common/auth/app-jwt.guard';
import type { CurrentAppUser } from '@/common/auth/app-jwt.guard';

import { PushService } from './push.service';

/// Where a handset says how to reach it.
///
/// | Method | Path            |
/// | ------ | --------------- |
/// | POST   | /devices        | register this device's FCM token
/// | DELETE | /devices/:token | forget it, on sign-out
@Controller('devices')
@UseGuards(AppJwtGuard)
export class PushController {
  constructor(private readonly push: PushService) {}

  @Post()
  async register(
    @AppUser() user: CurrentAppUser,
    @Body() body: { token?: string; platform?: string; appBuild?: unknown },
  ) {
    const token = body.token?.trim();
    if (!token) return { registered: false };

    // A plain body rather than a DTO, so anything that is not a sensible
    // build number is simply not recorded.
    const build = Number(body.appBuild);
    const appBuild = Number.isInteger(build) && build > 0 ? build : undefined;

    await this.push.register(user.objectId, token, body.platform, appBuild);
    return { registered: true, pushConfigured: this.push.isConfigured };
  }

  /// Signing out. The next person to use this handset must not be rung for the
  /// last person's consultations.
  @Delete(':token')
  async forget(@Param('token') token: string) {
    await this.push.forget(token);
    return { registered: false };
  }
}
