import { Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import { AppAuthModule } from '@/common/auth/app-auth.module';
import {
  Consultation,
  ConsultationSchema,
} from '@/database/schemas/consultation.schema';
import {
  Notification,
  NotificationSchema,
} from '@/database/schemas/notification.schema';

import { NotificationsController } from './notifications.controller';
import { NotificationsScheduler } from './notifications.scheduler';
import { NotificationsService } from './notifications.service';

/// Everything either app is told outside a call.
///
/// Registers `consultations` as well as its own collection because the sweeper
/// checks an appointment still stands before reminding anyone of it — a read,
/// never a write, so this does not import `ConsultationsModule` and the two do
/// not become a cycle.
///
/// Global for the same reason `PushModule` is: `ConsultationsService` announces
/// a booking the moment it writes one, and that should not mean every module
/// that books anything re-importing this.
@Global()
@Module({
  imports: [
    // The routes are behind AppJwtGuard, which needs JwtService and the users
    // collection. Being global makes the service injectable everywhere; it does
    // not make this module's own controller able to resolve a guard it never
    // imported.
    AppAuthModule,
    MongooseModule.forFeature([
      { name: Notification.name, schema: NotificationSchema },
      { name: Consultation.name, schema: ConsultationSchema },
    ]),
  ],
  controllers: [NotificationsController],
  providers: [NotificationsService, NotificationsScheduler],
  exports: [NotificationsService],
})
export class NotificationsModule {}
