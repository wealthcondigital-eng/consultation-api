import { Controller, Get, Query } from '@nestjs/common';

import { ReleasesService } from './releases.service';

/// `GET /app/latest?current=20` — the newest released version, for the
/// update popup, and how this phone must take it.
///
/// `current` is the build number the app is running. With it, the answer's
/// `requiredMode` is `immediate` when any newer release was marked immediate,
/// and the app then blocks itself until it is updated.
///
/// Unauthenticated on purpose: a version number and the Play listing's own
/// "What's new" text are public already, and the popup can appear before the
/// session is restored.
@Controller('app')
export class ReleasesController {
  constructor(private readonly releases: ReleasesService) {}

  @Get('latest')
  async latest(@Query('current') current?: string) {
    const build = current == null ? null : Number.parseInt(current, 10);
    return {
      release: await this.releases.latest(
        build != null && Number.isFinite(build) ? build : null,
      ),
    };
  }
}
