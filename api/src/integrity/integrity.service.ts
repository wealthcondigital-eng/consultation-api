import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';

import {
  IntegrityCheck,
  type IntegrityCheckDoc,
} from '@/database/schemas/integrity-check.schema';

import {
  decodeIntegrityToken,
  GoogleAccessToken,
  integrityPackageName,
  integrityRequestHash,
  judgeIntegrity,
  readIntegrityServiceAccount,
} from './play-integrity';

export interface IntegrityEvidence {
  action: string;
  token: string | null;
  nonce: string | null;
  clientError: string | null;
  userId: Types.ObjectId | null;
  status: number | null;
}

/// Checks a request's Play Integrity token with Google and records the result.
///
/// **Never throws and never blocks.** It is called after the response has been
/// sent (see `IntegrityInterceptor`), and every failure, including Google being
/// down or the key missing, becomes a row or a log line, not an error.
@Injectable()
export class IntegrityService {
  private readonly logger = new Logger(IntegrityService.name);
  private readonly accessToken: GoogleAccessToken | null;

  constructor(
    @InjectModel(IntegrityCheck.name)
    private readonly checks: Model<IntegrityCheckDoc>,
  ) {
    let key = null;
    try {
      key = readIntegrityServiceAccount();
    } catch (error) {
      this.logger.error(`Play Integrity key could not be read: ${String(error)}`);
    }
    this.accessToken = key ? new GoogleAccessToken(key) : null;
    if (!key) {
      this.logger.warn(
        'No service account for Play Integrity (PLAY_INTEGRITY_SERVICE_ACCOUNT or ' +
          'FIREBASE_SERVICE_ACCOUNT): tokens will be recorded as errors, not checked.',
      );
    }
  }

  async record(evidence: IntegrityEvidence): Promise<void> {
    try {
      const row = await this.judge(evidence);
      await this.checks.create({
        action: evidence.action,
        userId: evidence.userId,
        clientError: evidence.clientError,
        status: evidence.status,
        ...row,
      });
      if (row.outcome !== 'pass') {
        this.logger.log(
          `integrity ${evidence.action} ${row.outcome} ${row.reasons.join(',') || evidence.clientError || ''}`,
        );
      }
    } catch (error) {
      this.logger.error(`Could not record integrity check: ${String(error)}`);
    }
  }

  private async judge(evidence: IntegrityEvidence) {
    if (!evidence.token) {
      return { outcome: 'missing' as const, reasons: [] as string[] };
    }
    if (!this.accessToken) {
      return { outcome: 'error' as const, reasons: ['not_configured'] };
    }
    try {
      const packageName = integrityPackageName();
      const payload = await decodeIntegrityToken(
        await this.accessToken.get(),
        packageName,
        evidence.token,
      );
      return judgeIntegrity(payload, {
        packageName,
        requestHash: integrityRequestHash(evidence.action, evidence.nonce ?? ''),
        now: Date.now(),
      });
    } catch (error) {
      return {
        outcome: 'error' as const,
        reasons: [String(error instanceof Error ? error.message : error).slice(0, 300)],
      };
    }
  }
}
