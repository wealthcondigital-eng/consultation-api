import { Controller, Get } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';

import { PushService } from '@/push/push.service';

@Controller()
export class HealthController {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly push: PushService,
  ) {}

  /// Reports the database and push as well as the process.
  ///
  /// A health check that only proves the event loop is turning is the kind that
  /// stays green while every request fails on a dropped connection.
  ///
  /// `push` is here because its failure mode is silence. A deployment with no
  /// `FIREBASE_SERVICE_ACCOUNT` serves every route correctly and simply never
  /// rings a handset or sends a reminder — which is discovered by a doctor
  /// missing a 9 AM appointment, days later, rather than by anybody deploying.
  /// One line in a curl is the difference.
  @Get('health')
  health() {
    return {
      ok: this.connection.readyState === 1,
      database: {
        name: this.connection.name,
        state: STATES[this.connection.readyState] ?? 'unknown',
      },
      push: {
        configured: this.push.isConfigured,
      },
    };
  }
}

const STATES: Record<number, string> = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting',
};
