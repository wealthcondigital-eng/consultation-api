import { Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import { AppAuthModule } from '@/common/auth/app-auth.module';
import {
  DeviceToken,
  DeviceTokenSchema,
} from '@/database/schemas/device-token.schema';

import { PushController } from './push.controller';
import { PushService } from './push.service';

/// Global so anything that needs to ring a phone can inject `PushService`
/// without every feature module re-importing the same thing.
@Global()
@Module({
  imports: [
    // The device routes are behind AppJwtGuard, which needs JwtService. Global
    // makes PushService reachable everywhere; it does not make this module's
    // own controller able to resolve a guard it never imported.
    AppAuthModule,
    MongooseModule.forFeature([
      { name: DeviceToken.name, schema: DeviceTokenSchema },
    ]),
  ],
  controllers: [PushController],
  providers: [PushService],
  exports: [PushService],
})
export class PushModule {}
