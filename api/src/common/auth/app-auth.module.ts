import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { MongooseModule } from '@nestjs/mongoose';

import type { AppConfiguration } from '@/common/configuration';
import { User, UserSchema } from '@/database/schemas/user.schema';

import { AppJwtGuard } from './app-jwt.guard';

/// Everything needed to authenticate a **patient or doctor** request.
///
/// Imported by the feature modules that serve the app rather than registered
/// globally, so a module that has no business reading a session simply does not
/// get one. `AdminModule` keeps its own separate `JwtModule` and secret.
@Module({
  imports: [
    MongooseModule.forFeature([{ name: User.name, schema: UserSchema }]),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService<AppConfiguration, true>) => ({
        secret: config.get('appJwt.secret', { infer: true }),
      }),
    }),
  ],
  providers: [AppJwtGuard],
  exports: [AppJwtGuard, JwtModule, MongooseModule],
})
export class AppAuthModule {}
