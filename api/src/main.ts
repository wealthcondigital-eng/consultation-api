import 'reflect-metadata';

import { Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';

import { AppModule } from './app.module';
import { assertDataKey } from './common/crypto/data-cipher';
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

  // Once ConfigModule has read `.env`, and before the app takes a request:
  // production without the data key stops here rather than storing medical
  // records in the clear.
  const { encrypting } = assertDataKey();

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

  // Headers for a JSON API that nothing should frame, sniff or cache. HSTS is
  // set by nginx, which terminates TLS.
  const express = app.getHttpAdapter().getInstance() as {
    disable(setting: string): void;
  };
  express.disable('x-powered-by');
  app.use(
    (
      _request: unknown,
      response: { setHeader(name: string, value: string): void },
      next: () => void,
    ) => {
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('X-Frame-Options', 'DENY');
      response.setHeader('Referrer-Policy', 'no-referrer');
      response.setHeader('Cache-Control', 'no-store');
      next();
    },
  );

  // No CORS, deliberately. Nothing that calls this API is a browser: the Flutter
  // app is native, and the admin console calls it from its own server actions,
  // never from the page. Opening CORS here would only widen what a browser
  // could be tricked into doing with a stolen token.

  const config = app.get(ConfigService<AppConfiguration, true>);
  const port = config.get('port', { infer: true });

  // Loopback in production (`HOST=127.0.0.1`): only nginx, on the same
  // machine, should reach this port. Unset, every interface, so a phone on
  // the LAN can reach a development machine.
  const host = process.env.HOST?.trim() || '0.0.0.0';
  await app.listen(port, host);

  const logger = new Logger('bootstrap');
  logger.log(`API listening on http://${host}:${port}`);
  logger.log(
    encrypting
      ? 'Data encryption: ON (fields, documents, recordings)'
      : 'Data encryption: OFF — DATA_ENCRYPTION_KEY not set (development only)',
  );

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
