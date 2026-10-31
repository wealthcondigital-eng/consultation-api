import {
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import { AppJwtGuard, AppUser } from '@/common/auth/app-jwt.guard';
import type { CurrentAppUser } from '@/common/auth/app-jwt.guard';

import { NotificationsService, roleFilter } from './notifications.service';

/// The notifications page, and the bell's unread count.
///
/// | Method | Path                    |                                      |
/// | ------ | ----------------------- | ------------------------------------ |
/// | GET    | /notifications          | everything already due, newest first |
/// | POST   | /notifications/:id/read | one of them                          |
/// | POST   | /notifications/read     | all of them                          |
///
/// `GET` and `POST /read` take an optional `?role=patient|doctor`. One account
/// can hold both profiles, and a doctor using the app as a patient should not
/// see their practice's bookings under the patient bell. Any other value is
/// ignored rather than refused, so an older app still gets everything.
///
/// There is no `POST /notifications`, deliberately. The app does not write its
/// own: booking a slot is what creates them, and that happens here where the
/// booking is stored — which is also the only place that knows to write the
/// doctor's copy as well as the patient's.
@Controller('notifications')
@UseGuards(AppJwtGuard)
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  async list(@AppUser() user: CurrentAppUser, @Query('role') role?: string) {
    return {
      notifications: await this.notifications.listFor(
        user.objectId,
        roleFilter(role),
      ),
    };
  }

  /// Declared before `:id/read` would matter — Nest matches in declaration
  /// order, and a route registered after it would see `read` as an id.
  @Post('read')
  @HttpCode(204)
  async readAll(
    @AppUser() user: CurrentAppUser,
    @Query('role') role?: string,
  ): Promise<void> {
    await this.notifications.markAllRead(user.objectId, roleFilter(role));
  }

  @Post(':id/read')
  @HttpCode(204)
  async read(
    @AppUser() user: CurrentAppUser,
    @Param('id') id: string,
  ): Promise<void> {
    await this.notifications.markRead(user.objectId, id);
  }
}
