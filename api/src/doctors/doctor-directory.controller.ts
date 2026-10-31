import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import { AppJwtGuard } from '@/common/auth/app-jwt.guard';

import { DoctorsService } from './doctors.service';

/// Doctors as a **patient** sees them: the home feed and the listing screen.
///
/// A separate controller from `DoctorsController`, which is a doctor's own
/// record, because the two have different audiences and different rules. This
/// one serves approved doctors only, and never a registration number, a review
/// status or a payout detail — the fields simply are not in the shape it
/// returns (`ConsultationDoctorJson`), so no future edit here can leak one by
/// forgetting to strip it.
///
/// Registered **after** `DoctorsController` in the module so the literal `/me/*`
/// and `/applications/*` routes match before `:id` gets a chance at them.
///
/// | Method | Path            |
/// | ------ | --------------- |
/// | GET    | /doctors        | ?speciality= &search= &availableNow= &limit=
/// | GET    | /doctors/:id    | the full profile, with its first reviews
/// | GET    | /doctors/:id/reviews | ?limit=
/// | GET    | /doctors/:id/photo   | the bytes
@Controller('doctors')
@UseGuards(AppJwtGuard)
export class DoctorDirectoryController {
  constructor(private readonly doctors: DoctorsService) {}

  @Get()
  async list(
    @Query('speciality') speciality?: string,
    @Query('search') search?: string,
    @Query('availableNow') availableNow?: string,
    @Query('limit') limit?: string,
  ) {
    const doctors = await this.doctors.directory({
      speciality,
      search,
      // Query strings have no booleans. Only the explicit string counts, so a
      // stray `?availableNow=false` does not read as true for being present.
      availableNow: availableNow === 'true',
      limit: Number(limit) || undefined,
    });

    return { doctors };
  }

  @Get(':id')
  async byId(@Param('id') id: string) {
    const doctor = await this.doctors.directoryById(id);
    return { doctor };
  }

  /// `GET /doctors/:id/reviews?limit=` — what patients wrote about them.
  ///
  /// The profile read already carries the first few, so this is the See all
  /// tap rather than a request the detail screen has to make before it can
  /// render anything.
  @Get(':id/reviews')
  async reviews(@Param('id') id: string, @Query('limit') limit?: string) {
    const reviews = await this.doctors.reviewsById(id, Number(limit) || 30);
    return { reviews };
  }

  /// `GET /doctors/:id/photo` — the doctor's photo, for a patient's screens.
  ///
  /// Behind the same token as the rest of the directory, and `no-store` for
  /// the same reason `/doctors/me/photo` is.
  @Get(':id/photo')
  async photo(@Param('id') id: string, @Res() response: Response) {
    const stored = await this.doctors.directoryPhoto(id);

    if (!stored) {
      throw new NotFoundException({
        code: 'photo_missing',
        message: 'This doctor has not added a photo.',
      });
    }

    response
      .status(200)
      .setHeader('content-type', stored.mimeType)
      .setHeader('content-length', String(stored.sizeBytes))
      .setHeader('cache-control', 'no-store')
      .setHeader('x-robots-tag', 'noindex, nofollow');

    stored.stream.pipe(response);
  }

  /// `GET /doctors/:id/schedule?days=` — the slots a patient may book.
  ///
  /// The read the app had no way to make. A doctor's hours were only reachable
  /// through `/doctors/me/availability`, which is their own record, so the
  /// patient side had nothing to build a grid from and fell back to invented
  /// surgery hours — a doctor could block out Tuesday evenings and no patient
  /// saw any difference.
  ///
  /// What is already taken, what counts as "now" and how long a consultation
  /// runs are all decided in the service, because only this side can answer
  /// them. See `DoctorsService.scheduleById`.
  @Get(':id/schedule')
  async schedule(@Param('id') id: string, @Query('days') days?: string) {
    return this.doctors.scheduleById(id, Number(days) || undefined);
  }
}
