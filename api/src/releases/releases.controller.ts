import { Controller, Get } from '@nestjs/common';

import { ReleasesService } from './releases.service';

/// `GET /app/latest` — the newest released version, for the update popup.
///
/// Unauthenticated on purpose: a version number and the Play listing's own
/// "What's new" text are public already, and the popup can appear before the
/// session is restored.
@Controller('app')
export class ReleasesController {
  constructor(private readonly releases: ReleasesService) {}

  @Get('latest')
  async latest() {
    return { release: await this.releases.latest() };
  }
}
