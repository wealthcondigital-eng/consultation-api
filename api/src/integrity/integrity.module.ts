import { Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import {
  IntegrityCheck,
  IntegrityCheckSchema,
} from '@/database/schemas/integrity-check.schema';

import { IntegrityInterceptor } from './integrity.interceptor';
import { IntegrityService } from './integrity.service';

/// Play Integrity checks, recorded (not enforced) on booking and payment.
/// Global so any controller can use `@IntegrityCheck('…')` without importing it.
@Global()
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: IntegrityCheck.name, schema: IntegrityCheckSchema },
    ]),
  ],
  providers: [IntegrityService, IntegrityInterceptor],
  exports: [IntegrityService, IntegrityInterceptor],
})
export class IntegrityModule {}
