import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';

import { AdminModule } from './admin/admin.module';
import { ConsultationsModule } from './consultations/consultations.module';
import { NotificationsModule } from './notifications/notifications.module';
import { PushModule } from './push/push.module';
import { ReleasesModule } from './releases/releases.module';
import { DoctorsModule } from './doctors/doctors.module';
import { PatientsModule } from './patients/patients.module';
import { PaymentsModule } from './payments/payments.module';
import { RecordingsModule } from './recordings/recordings.module';
import { configuration, type AppConfiguration } from './common/configuration';
import { HealthController } from './health.controller';
import { IntegrityModule } from './integrity/integrity.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
      // The API and the Express service both read `../server/.env` values today.
      // This app keeps its own file so the two can hold different secrets.
      envFilePath: ['.env'],
      cache: true,
    }),
    MongooseModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService<AppConfiguration, true>) => ({
        uri: config.get('mongoUri', { infer: true }),
        // Fail fast rather than queuing writes against a server that is not
        // there — the same setting as server/src/db/mongo.js.
        serverSelectionTimeoutMS: 10_000,
      }),
    }),
    // Play Integrity, recorded on booking and payment. Global, so first.
    IntegrityModule,
    AdminModule,
    // The two app-facing modules. They authenticate under the app's own
    // session secret rather than the admin one, so neither token opens the
    // other's routes.
    PatientsModule,
    DoctorsModule,
    // The instant-consultation broker. It reads both profile collections, and
    // `DoctorsModule` reads its rows for the dashboard — the two are a cycle at
    // the data level, which is why the dashboard queries `consultations`
    // directly rather than importing the service.
    ConsultationsModule,
    // Money. After ConsultationsModule because a payment marks a booking
    // paid, and the booking has to exist as a concept first; it imports no
    // service from it, only the collection.
    PaymentsModule,
    PushModule,
    // Depends on PushModule's service, and ConsultationsModule depends on this
    // one's — so it sits after both. The sweeper inside it starts with the
    // module, which is what makes a reminder written last night arrive today.
    NotificationsModule,
    // The Play watcher and the "new version" push. Uses PushModule's service.
    ReleasesModule,
    // Call recordings. Reads consultations and doctors directly, like the
    // dashboards do; PatientsModule imports it for account deletion.
    RecordingsModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
