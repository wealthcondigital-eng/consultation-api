import 'reflect-metadata';

import { Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';

import { AppModule } from './app.module';
import { ApiExceptionFilter } from './common/api-exception.filter';
import type { AppConfiguration } from './common/configuration';
import { paymentsEnabledFromEnv } from './common/payments-enabled';
import { validationExceptionFactory } from './common/validation-message';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    bufferLogs: true,
    // Keeps the untouched request bytes on `request.rawBody`, which the
    // Razorpay webhook needs and nothing else does. The signature is an HMAC
    // over the body exactly as Razorpay serialised it, so re-encoding the
    // parsed JSON does not reproduce it — key order, unicode escaping and
    // number formatting all differ, and the mismatch looks precisely like a
    // wrong secret. Costs one extra buffer per request; worth it against an
    // afternoon of debugging a signature that can never match.
    rawBody: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      // Strips anything the DTO does not declare, so an extra field in a request
      // body cannot reach a service that happens to spread it.
      whitelist: true,
      forbidNonWhitelisted: false,
      transform: true,
      // The DTO messages are written to be shown to a user. Nest's default
      // flattening prefixes the property path, which would put
      // "bankAccount.An account number is 9 to 18 digits." in front of a doctor.
      exceptionFactory: validationExceptionFactory,
    }),
  );

  app.useGlobalFilters(new ApiExceptionFilter());

  // No CORS, deliberately. Nothing that calls this API is a browser: the Flutter
  // app is native, and the admin console calls it from its own server actions,
  // never from the page. Opening CORS here would only widen what a browser
  // could be tricked into doing with a stolen token.

  const config = app.get(ConfigService<AppConfiguration, true>);
  const port = config.get('port', { infer: true });

  await app.listen(port);

  const logger = new Logger('bootstrap');
  logger.log(`API listening on http://localhost:${port}`);

  // Said out loud at every start, because test or live is the one setting
  // whose mistake is invisible until money does or does not move.
  const razorpay = config.get('razorpay', { infer: true });
  logger.log(
    `Razorpay mode: ${razorpay.mode.toUpperCase()} · key ` +
      `${razorpay.keyId ? `${razorpay.keyId.slice(0, 13)}…` : 'NOT SET'} · ` +
      `payments ${paymentsEnabledFromEnv() ? 'ON' : 'OFF'}`,
  );
}

void bootstrap();
