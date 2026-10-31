import {
  Injectable,
  MiddlewareConsumer,
  Module,
  NestMiddleware,
  NestModule,
  PayloadTooLargeException,
  RequestMethod,
} from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { raw, type NextFunction, type Request, type Response } from 'express';

import { AppAuthModule } from '@/common/auth/app-auth.module';
import {
  CallRecording,
  CallRecordingSchema,
} from '@/database/schemas/call-recording.schema';
import {
  Consultation,
  ConsultationSchema,
} from '@/database/schemas/consultation.schema';
import { Doctor, DoctorSchema } from '@/database/schemas/doctor.schema';

import { RecordingStorageService } from './recording-storage.service';
import { RecordingsController } from './recordings.controller';
import { RecordingsService } from './recordings.service';
import { TranscriptWorker } from './transcript-worker';
import { TranscriptionService } from './transcription.service';

/// Reads a chunk upload's body as raw bytes, on the chunk route only.
///
/// Nest's default parsers handle JSON and forms; an octet-stream body would
/// arrive unread. Mounted here rather than globally in `main.ts` so no other
/// route starts accepting binary bodies, and with a limit of one part plus a
/// little slack. Any content type is accepted, because the route has exactly
/// one kind of body and Dart's `http` is not reliable about setting one.
///
/// Wrapped in a promise so a refusal is thrown inside Nest — and so reaches
/// `ApiExceptionFilter` as the house error shape — rather than being handed to
/// Express's own error page by `next(error)`.
@Injectable()
class RawChunkBodyMiddleware implements NestMiddleware {
  private readonly parse = raw({
    type: () => true,
    limit: RecordingsService.chunkSize + 64 * 1024,
  });

  use(request: Request, response: Response, next: NextFunction): Promise<void> {
    return new Promise((resolve, reject) => {
      this.parse(request, response, (error?: unknown) => {
        if (!error) return resolve(next());

        reject(
          (error as { type?: string }).type === 'entity.too.large'
            ? new PayloadTooLargeException({
                code: 'chunk_too_large',
                message: 'That part of the recording is too large.',
              })
            : error,
        );
      });
    });
  }
}

/// Call recordings: the schema, the `recordings` GridFS bucket, the routes and
/// the background transcription of finished recordings.
///
/// Registers `consultations` and `doctors` for reads only — who may record a
/// call, and how to name the doctor on a list — rather than importing
/// `ConsultationsModule`. Exports the service for account deletion, which
/// erases a patient's recordings along with the rest of them.
@Module({
  imports: [
    AppAuthModule,
    MongooseModule.forFeature([
      { name: CallRecording.name, schema: CallRecordingSchema },
      { name: Consultation.name, schema: ConsultationSchema },
      { name: Doctor.name, schema: DoctorSchema },
    ]),
  ],
  controllers: [RecordingsController],
  providers: [
    RecordingsService,
    RecordingStorageService,
    TranscriptionService,
    TranscriptWorker,
  ],
  exports: [RecordingsService],
})
export class RecordingsModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(RawChunkBodyMiddleware)
      .forRoutes({ path: 'recordings/:id/chunks/:index', method: RequestMethod.PUT });
  }
}
