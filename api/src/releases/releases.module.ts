import { Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import {
  AppRelease,
  AppReleaseSchema,
} from '@/database/schemas/app-release.schema';

import { ReleaseWatcher } from './release-watcher';
import { ReleasesController } from './releases.controller';
import { ReleasesService } from './releases.service';

/// App versions: the Play watcher, the "new version" push, and the endpoint
/// the update popup reads. Global so the admin module's manual announce can
/// inject the service without importing this.
@Global()
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: AppRelease.name, schema: AppReleaseSchema },
    ]),
  ],
  controllers: [ReleasesController],
  providers: [ReleasesService, ReleaseWatcher],
  exports: [ReleasesService],
})
export class ReleasesModule {}
