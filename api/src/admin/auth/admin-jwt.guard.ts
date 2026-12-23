import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
  SetMetadata,
  createParamDecorator,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';

import { canDecide, type AdminRole } from '@/database/schemas/admin-user.schema';
import type { AppConfiguration } from '@/common/configuration';
import { AdminAuthService, type AdminTokenClaims } from './admin-auth.service';

export interface CurrentAdmin {
  id: string;
  email: string;
  fullName: string;
  role: AdminRole;
}

interface AuthedRequest extends Request {
  admin?: CurrentAdmin;
}

/// Marks a route as requiring a role that may record decisions. An auditor gets
/// 403 on these and 200 on everything else.
export const REQUIRES_DECIDE = 'requiresDecide';
export const RequiresDecide = () => SetMetadata(REQUIRES_DECIDE, true);

/// Injects the administrator the guard resolved.
export const Admin = createParamDecorator(
  (_data: unknown, context: ExecutionContext): CurrentAdmin => {
    const request = context.switchToHttp().getRequest<AuthedRequest>();
    if (!request.admin) {
      // Unreachable behind the guard. Thrown rather than returned as undefined
      // so a route accidentally left unguarded fails closed.
      throw new UnauthorizedException({
        code: 'session_missing',
        message: 'Please sign in again to continue.',
      });
    }
    return request.admin;
  },
);

/// Rejects any request without a valid **admin** bearer token.
///
/// Two checks that matter beyond the signature: the `audience` claim, so an app
/// session token cannot reach an admin route; and a fresh read of the
/// administrator, so a deactivated account stops working at once rather than
/// when its token happens to expire.
@Injectable()
export class AdminJwtGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly auth: AdminAuthService,
    private readonly config: ConfigService<AppConfiguration, true>,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthedRequest>();

    const header = request.header('authorization') ?? '';
    const [scheme, token] = header.split(' ');

    if (scheme?.toLowerCase() !== 'bearer' || !token) {
      throw new UnauthorizedException({
        code: 'session_missing',
        message: 'Please sign in again to continue.',
      });
    }

    let claims: AdminTokenClaims;
    try {
      claims = await this.jwt.verifyAsync<AdminTokenClaims>(token, {
        audience: this.config.get('adminJwt.audience', { infer: true }),
        // Pinned, so a token cannot choose how it is checked.
        algorithms: ['HS256'],
      });
    } catch {
      throw new UnauthorizedException({
        code: 'session_invalid',
        message: 'Your session has ended. Please sign in again.',
      });
    }

    const admin = await this.auth.findActiveById(claims.sub);

    request.admin = {
      id: admin.id,
      email: admin.email,
      fullName: admin.fullName,
      role: admin.role,
    };

    const needsDecide = this.reflector.getAllAndOverride<boolean>(REQUIRES_DECIDE, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (needsDecide && !canDecide(admin.role)) {
      throw new ForbiddenException({
        code: 'read_only_role',
        message: 'Your account can read the queue but not decide applications.',
      });
    }

    return true;
  }
}
