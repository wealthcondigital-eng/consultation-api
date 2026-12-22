import {
  applyDecorators,
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
  SetMetadata,
  UseInterceptors,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import type { Observable } from 'rxjs';

import type { CurrentAppUser } from '@/common/auth/app-jwt.guard';

import { IntegrityService } from './integrity.service';

const INTEGRITY_ACTION = 'integrity:action';

/// Records a Play Integrity check for this route, after the response is sent.
///
/// `action` is fixed here, on the server, and is part of what the app's token
/// is bound to, so a token fetched for one action does not pass on another.
/// Log only: the route behaves exactly as it did without it.
export const IntegrityCheck = (action: string) =>
  applyDecorators(
    SetMetadata(INTEGRITY_ACTION, action),
    UseInterceptors(IntegrityInterceptor),
  );

@Injectable()
export class IntegrityInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly integrity: IntegrityService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const action = this.reflector.get<string>(INTEGRITY_ACTION, context.getHandler());
    const http = context.switchToHttp();
    const request = http.getRequest<Request & { appUser?: CurrentAppUser }>();
    const response = http.getResponse<Response>();

    if (action) {
      const header = (name: string) => request.header(name)?.trim() || null;
      const evidence = {
        action,
        token: header('x-integrity-token'),
        nonce: header('x-integrity-nonce'),
        clientError: header('x-integrity-error')?.slice(0, 120) ?? null,
      };
      // On `finish`, not in the handler's pipeline: the user is not kept
      // waiting on Google, and the status is the one actually sent, errors
      // included.
      response.once('finish', () => {
        void this.integrity.record({
          ...evidence,
          userId: request.appUser?.objectId ?? null,
          status: response.statusCode,
        });
      });
    }

    return next.handle();
  }
}
