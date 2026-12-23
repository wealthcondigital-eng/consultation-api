import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
  createParamDecorator,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import type { Request } from 'express';
import { Model, Types } from 'mongoose';

import type { AppConfiguration } from '@/common/configuration';
import { User, type UserDoc } from '@/database/schemas/user.schema';

/// What server/src/services/tokens.js puts in an app session token. `sub` is
/// the user's Mongo id; the rest is convenience, not authority.
export interface AppTokenClaims {
  sub: string;
  phone: string;
  role: 'patient' | 'doctor' | null;
}

export interface CurrentAppUser {
  id: string;
  objectId: Types.ObjectId;
  phone: string;
  role: 'patient' | 'doctor' | null;
}

interface AuthedRequest extends Request {
  appUser?: CurrentAppUser;
}

/// Injects the signed-in app user the guard resolved.
export const AppUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext): CurrentAppUser => {
    const request = context.switchToHttp().getRequest<AuthedRequest>();
    if (!request.appUser) {
      // Unreachable behind the guard. Thrown rather than returned as undefined
      // so a route accidentally left unguarded fails closed.
      throw new UnauthorizedException({
        code: 'session_missing',
        message: 'Please sign in again to continue.',
      });
    }
    return request.appUser;
  },
);

/// Rejects any request without a valid **app** bearer token.
///
/// The counterpart to `AdminJwtGuard`, and deliberately not the same class: the
/// two verify under different secrets, so neither token opens the other's
/// routes. An admin token presented here fails the signature check; an app
/// token presented to an admin route fails both the signature and the audience.
///
/// Behaviour matches `server/src/middleware/require-auth.js` on purpose, so a
/// route answers the same whichever service serves it during the migration:
/// the user is **looked up**, not trusted from the claims, because a token
/// outlives the account it was minted for.
@Injectable()
export class AppJwtGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService<AppConfiguration, true>,
    @InjectModel(User.name) private readonly users: Model<UserDoc>,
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

    let claims: AppTokenClaims;
    try {
      claims = await this.jwt.verifyAsync<AppTokenClaims>(token, {
        secret: this.config.get('appJwt.secret', { infer: true }),
        issuer: this.config.get('appJwt.issuer', { infer: true }),
        // Pinned, so a token cannot choose how it is checked.
        algorithms: ['HS256'],
      });
    } catch {
      // One message for expired and malformed alike. The app sends the user
      // back to the login screen either way, and the difference is not
      // something a caller should be able to probe for.
      throw new UnauthorizedException({
        code: 'session_invalid',
        message: 'Your session has ended. Please sign in again.',
      });
    }

    if (!Types.ObjectId.isValid(claims.sub)) {
      throw new UnauthorizedException({
        code: 'session_invalid',
        message: 'Your session has ended. Please sign in again.',
      });
    }

    const user = await this.users.findById(claims.sub).exec();
    if (!user) {
      throw new UnauthorizedException({
        code: 'session_invalid',
        message: 'Please sign in again to continue.',
      });
    }

    request.appUser = {
      id: user.id as string,
      objectId: user._id as Types.ObjectId,
      // Read from the record, not the token: a stale claim should not decide
      // which record the request goes on to write.
      phone: user.phone,
      role: user.role,
    };

    return true;
  }
}
