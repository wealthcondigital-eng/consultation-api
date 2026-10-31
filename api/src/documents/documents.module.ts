import { Module } from '@nestjs/common';

import { DocumentStorageService } from './document-storage.service';

/// Where a doctor's uploaded files live.
///
/// Imported by both `DoctorsModule` (which writes) and `AdminModule` (which
/// reads), because a document has exactly one store and neither side should
/// carry its own copy of where that is. The service takes the Mongoose
/// connection, which `MongooseModule.forRootAsync` in `AppModule` publishes
/// globally, so this module registers no models of its own.
@Module({
  providers: [DocumentStorageService],
  exports: [DocumentStorageService],
})
export class DocumentsModule {}
