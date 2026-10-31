import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';

/// Shapes every error into the one body both clients already parse.
///
/// The two clients read different fields, and neither is going to change:
///
///  * the Flutter `ApiClient` reads `error.message`
///    (consultation_app/lib/core/network/api_client.dart → `_toFailure`)
///  * the console's `ApiClient` reads `message`
///    (consultation_admin/src/core/network/api-client.ts)
///
/// So the body carries both. Duplication in one small envelope is a better
/// trade than a client-specific error format or a breaking change to a working
/// app already in people's hands.
///
/// The message is written to be shown to a user as-is — the API owns the
/// wording, so error copy lives in one place rather than being reinvented per
/// client. `code` is for the rare case where a client must *act* differently
/// rather than just say something different.
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = 'unexpected';
    let message = 'Something went wrong. Please try again.';
    // Indexes a client must act on — the parts of a recording still to upload
    // on `chunks_missing`. The one extra field passed through; anything else
    // on an exception body stays server-side.
    let missing: number[] | undefined;

    const upload = uploadFailure(exception);

    if (upload) {
      ({ status, code, message } = upload);
      this.logger.warn(`upload refused: ${upload.reason}`);
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();

      if (typeof body === 'string') {
        message = body;
      } else if (body && typeof body === 'object') {
        const shaped = body as {
          message?: unknown;
          code?: unknown;
          missing?: unknown;
        };
        if (Array.isArray(shaped.missing)) missing = shaped.missing as number[];

        // `class-validator` hands us an array of messages. The first is the one
        // worth showing; the rest are the same form failing in other ways.
        if (Array.isArray(shaped.message)) {
          message = String(shaped.message[0] ?? message);
        } else if (typeof shaped.message === 'string') {
          message = shaped.message;
        }

        if (typeof shaped.code === 'string') code = shaped.code;
      }

      if (code === 'unexpected') code = defaultCodeFor(status);
    } else {
      // An unexpected throw. Logged with its stack, and answered with a generic
      // message — an internal error's text is not fit to show a reviewer.
      this.logger.error(
        exception instanceof Error ? exception.message : String(exception),
        exception instanceof Error ? exception.stack : undefined,
      );
    }

    response.status(status).json({
      message,
      error: missing ? { code, message, missing } : { code, message },
    });
  }
}

/// A request whose body was refused before any handler saw it, or null.
///
/// Three sources, none of which arrives in a shape this filter would otherwise
/// answer well, and all three of which a doctor meets on the registration form:
///
///  1. **Multer, via Nest.** `FileInterceptor` catches `MulterError` and
///     re-throws it as a plain `PayloadTooLargeException`/`BadRequestException`
///     carrying multer's own English — so `LIMIT_FILE_SIZE` reached the doctor
///     as "File too large" under `code: unexpected`, and picking the wrong
///     field said "Unexpected field - file". The original `code` does not
///     survive that transform, so it is recovered here from the status and the
///     message instead.
///  2. **Multer, thrown directly.** Kept for a caller that does not come
///     through Nest's interceptor. Matched on `name` rather than by importing
///     multer, which is a transitive dependency of `@nestjs/platform-express`
///     and not one this service declares.
///  3. **body-parser.** An oversized JSON body throws `PayloadTooLargeError`,
///     a plain `Error` — not an `HttpException` — so it fell through to the
///     catch-all and a doctor was told "Something went wrong. Please try again."
///     for a request that was merely too big to accept.
function uploadFailure(exception: unknown): UploadFailure | null {
  if (!(exception instanceof Error)) return null;

  const tooLarge = (status: number, reason: string): UploadFailure => ({
    status,
    code: 'file_too_large',
    message: 'That file is larger than 10 MB. Try a smaller scan.',
    reason,
  });

  const rejected = (reason: string): UploadFailure => ({
    status: HttpStatus.BAD_REQUEST,
    code: 'upload_rejected',
    message: 'That file could not be uploaded. Try again.',
    reason,
  });

  // (3) body-parser, before Nest sees the request at all.
  if ((exception as { type?: string }).type === 'entity.too.large') {
    return {
      status: HttpStatus.PAYLOAD_TOO_LARGE,
      code: 'payload_too_large',
      message: 'That was too much data to send at once. Try again.',
      reason: exception.message,
    };
  }

  // (2) multer, unwrapped.
  if (exception.name === 'MulterError') {
    return (exception as { code?: string }).code === 'LIMIT_FILE_SIZE'
      ? tooLarge(HttpStatus.PAYLOAD_TOO_LARGE, exception.message)
      : rejected(exception.message);
  }

  // (1) multer, as Nest re-throws it. Recognised by the pairing of a status
  // multer causes with a message only multer writes — and by carrying no
  // `code`, which every exception this service raises itself does. A 413 from
  // `DocumentStorageService` therefore keeps its own wording and never reaches
  // here.
  if (exception instanceof HttpException && !hasOwnCode(exception)) {
    const status = exception.getStatus();
    const text = messageOf(exception);

    if (status === HttpStatus.PAYLOAD_TOO_LARGE && text === 'File too large') {
      return tooLarge(status, text);
    }

    if (status === HttpStatus.BAD_REQUEST && isMulterMessage(text)) {
      return rejected(text);
    }
  }

  return null;
}

interface UploadFailure {
  status: number;
  code: string;
  message: string;
  /// What actually went wrong, for the log. Never sent to the client.
  reason: string;
}

/// Multer's own wording, which it appends a field name to for some codes. The
/// list is short because multer's is: these are every limit it enforces.
const MULTER_MESSAGES = [
  'File too large',
  'Too many files',
  'Unexpected field',
  'Too many parts',
  'Field name too long',
  'Field value too long',
  'Too many fields',
];

function isMulterMessage(text: string): boolean {
  return MULTER_MESSAGES.some((known) => text.startsWith(known));
}

/// True when the exception was raised by this service, which always names a
/// `code`. What tells our own errors apart from ones the framework re-threw.
function hasOwnCode(exception: HttpException): boolean {
  const body = exception.getResponse();
  return (
    typeof body === 'object' &&
    body !== null &&
    typeof (body as { code?: unknown }).code === 'string'
  );
}

function messageOf(exception: HttpException): string {
  const body = exception.getResponse();
  if (typeof body === 'string') return body;

  const shaped = (body ?? {}) as { message?: unknown };
  return typeof shaped.message === 'string' ? shaped.message : '';
}

function defaultCodeFor(status: number): string {
  switch (status) {
    case HttpStatus.BAD_REQUEST:
      return 'bad_request';
    case HttpStatus.UNAUTHORIZED:
      return 'session_invalid';
    case HttpStatus.FORBIDDEN:
      return 'forbidden';
    case HttpStatus.NOT_FOUND:
      return 'not_found';
    case HttpStatus.CONFLICT:
      return 'conflict';
    default:
      return 'unexpected';
  }
}
