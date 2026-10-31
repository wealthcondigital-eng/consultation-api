import { Controller, Get, Query, UseGuards } from '@nestjs/common';

import { AdminJwtGuard } from '../auth/admin-jwt.guard';
import {
  DoctorEarningsService,
  EARNINGS_PERIODS,
  type EarningsPeriod,
} from './doctor-earnings.service';

/// `GET /admin/earnings/doctors?period=week|month|year` — onboarded doctors,
/// with how many consultations each has done and what they were billed at.
///
/// Under `earnings/` rather than `doctors/` so it can never be read as
/// `doctors/:doctorId`. Read-only, so it needs the admin guard and nothing
/// more: a reviewer who cannot decide may still read the costing.
@Controller('admin/earnings')
@UseGuards(AdminJwtGuard)
export class DoctorEarningsController {
  constructor(private readonly earnings: DoctorEarningsService) {}

  @Get('doctors')
  async doctors(@Query('period') period?: string) {
    const chosen = EARNINGS_PERIODS.includes(period as EarningsPeriod)
      ? (period as EarningsPeriod)
      : 'month';

    return { report: await this.earnings.report(chosen) };
  }
}
