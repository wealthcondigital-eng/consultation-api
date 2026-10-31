import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';

import { configuration, type AppConfiguration } from '@/common/configuration';
import { AdminUser, AdminUserSchema } from '@/database/schemas/admin-user.schema';
import { Doctor, DoctorSchema } from '@/database/schemas/doctor.schema';
import { User, UserSchema } from '@/database/schemas/user.schema';
import {
  VerificationEvent,
  VerificationEventSchema,
} from '@/database/schemas/verification-event.schema';

/// A context with just the models the seeder writes. Deliberately separate from
/// `AppModule` so seeding never starts an HTTP listener.
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [configuration], envFilePath: ['.env'] }),
    MongooseModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService<AppConfiguration, true>) => ({
        uri: config.get('mongoUri', { infer: true }),
        serverSelectionTimeoutMS: 10_000,
      }),
    }),
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: AdminUser.name, schema: AdminUserSchema },
      { name: Doctor.name, schema: DoctorSchema },
      { name: VerificationEvent.name, schema: VerificationEventSchema },
    ]),
  ],
})
export class SeedModule {}
