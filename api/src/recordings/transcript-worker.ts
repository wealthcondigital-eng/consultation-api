import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';

import { encryptText } from '@/common/crypto/data-cipher';
import {
  CallRecording,
  type CallRecordingDoc,
} from '@/database/schemas/call-recording.schema';

import { TranscriptionService } from './transcription.service';

/// Transcribes ready recordings, one at a time, in the background.
///
/// A plain interval for the same reasons as the reminder sweeper. The state
/// lives on the row, so a restart loses nothing: a recording that was mid-way
/// sits in `processing` until it is fifteen minutes stale and is claimed
/// again. `RecordingsService.complete` calls `kick` so a new recording does
/// not wait out the interval.
///
/// `TRANSCRIPTS=off` turns it off entirely. Without `OPENAI_API_KEY` it still
/// runs, but only to mark recordings `unavailable` so the app stops waiting;
/// once a key is set, those are claimed and transcribed like pending ones.
@Injectable()
export class TranscriptWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TranscriptWorker.name);

  private static readonly everyMs = 60_000;
  private static readonly maxAttempts = 3;

  /// Longer than the slowest honest run (ffmpeg and the upload are each
  /// capped at ten minutes), so only a process that died is overtaken.
  private static readonly staleMs = 15 * 60_000;

  private timer: NodeJS.Timeout | null = null;
  private enabled = false;
  private running = false;

  /// Set by a `kick` that lands mid-run, so the run goes round once more
  /// rather than leaving the new recording for the next interval.
  private again = false;

  /// The last failure logged, so an outage is one log line, not one a minute.
  private lastError = '';

  constructor(
    @InjectModel(CallRecording.name)
    private readonly recordings: Model<CallRecordingDoc>,
    private readonly transcription: TranscriptionService,
  ) {}

  onModuleInit(): void {
    if (process.env.TRANSCRIPTS === 'off') {
      this.logger.log('call transcripts are off (TRANSCRIPTS=off)');
      return;
    }

    this.enabled = true;

    const engine = this.transcription.engine;
    if (engine) {
      this.logger.log(
        `transcribing recordings with ${engine === 'local' ? 'whisper.cpp on this server' : 'OpenAI'} ` +
          `every ${TranscriptWorker.everyMs / 1000}s`,
      );
    } else {
      // Checked again on every run: installing whisper later starts
      // transcripts without a restart.
      this.logger.warn(
        'no transcription engine (run scripts/setup-whisper.sh) — recordings are marked transcript-unavailable',
      );
    }

    this.timer = setInterval(() => void this.tick(), TranscriptWorker.everyMs);
    this.timer.unref();

    // Shortly after boot rather than at once, so the first read does not race
    // the database connection.
    setTimeout(() => void this.tick(), 5_000).unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.enabled = false;
  }

  /// Starts a run now. Never throws and is not meant to be awaited.
  kick(): void {
    if (!this.enabled) return;
    if (this.running) {
      this.again = true;
      return;
    }
    void this.tick();
  }

  private async tick(): Promise<void> {
    if (this.running || !this.enabled) return;
    this.running = true;

    try {
      do {
        this.again = false;
        await this.drain();
      } while (this.again && this.enabled);
      this.lastError = '';
    } catch (error) {
      // Swallowed: an unhandled rejection out of an interval takes the API
      // down, and a Mongo blip must not be what stops consultations.
      const message = String(error);
      if (message !== this.lastError) {
        this.logger.warn(`transcript run failed: ${message}`);
        this.lastError = message;
      }
    } finally {
      this.running = false;
    }
  }

  /// Works through everything claimable. A recording that fails is left for
  /// the next interval rather than retried at once, so an OpenAI outage
  /// spends its three attempts over minutes, not milliseconds.
  private async drain(): Promise<void> {
    if (!this.transcription.configured) {
      await this.recordings
        .updateMany(
          { status: 'ready', transcriptStatus: { $in: ['pending', null] } },
          { $set: { transcriptStatus: 'unavailable' } },
        )
        .exec();
      return;
    }

    const stale = new Date(Date.now() - TranscriptWorker.staleMs);

    // Out of attempts and stale: the process died on its last try.
    await this.recordings
      .updateMany(
        {
          transcriptStatus: 'processing',
          updatedAt: { $lt: stale },
          transcriptAttempts: { $gte: TranscriptWorker.maxAttempts },
        },
        { $set: { transcriptStatus: 'failed', transcriptError: 'timed out' } },
      )
      .exec();

    const failedNow: Types.ObjectId[] = [];

    while (this.enabled) {
      const claimed = await this.claim(stale, failedNow);
      if (!claimed) return;
      if (!(await this.process(claimed))) failedNow.push(claimed._id);
    }
  }

  /// Atomically moves one recording to `processing`. Newest first: a backlog
  /// should not keep the call someone just finished waiting.
  private claim(
    stale: Date,
    exclude: Types.ObjectId[],
  ): Promise<CallRecordingDoc | null> {
    const underLimit = { transcriptAttempts: { $lt: TranscriptWorker.maxAttempts } };

    return this.recordings
      .findOneAndUpdate(
        {
          _id: { $nin: exclude },
          status: 'ready',
          storageKey: { $ne: null },
          $or: [
            { transcriptStatus: { $in: ['pending', 'unavailable', null] } },
            { transcriptStatus: 'failed', ...underLimit },
            { transcriptStatus: 'processing', updatedAt: { $lt: stale }, ...underLimit },
            // Made before transcripts were always English: redone once.
            { transcriptStatus: 'ready', transcriptInEnglish: { $ne: true } },
          ],
        },
        {
          $set: { transcriptStatus: 'processing', transcriptError: null },
          $inc: { transcriptAttempts: 1 },
        },
        { new: true, sort: { createdAt: -1 } },
      )
      .exec();
  }

  /// Transcribes one claimed recording and records the outcome. True on success.
  private async process(recording: CallRecordingDoc): Promise<boolean> {
    try {
      const transcript = await this.transcription.transcribe(recording);

      await this.recordings
        .updateOne(
          { _id: recording._id },
          {
            $set: {
              transcriptStatus: 'ready',
              // What was said in a consultation: encrypted at rest, like
              // the recording itself. See `data-cipher.ts`.
              transcriptText: encryptText(transcript.text),
              transcriptSegments: transcript.segments.map((segment) => ({
                ...segment,
                text: encryptText(segment.text),
              })),
              transcriptLanguage: transcript.language,
              transcriptInEnglish: true,
              transcriptError: null,
              transcribedAt: new Date(),
            },
          },
        )
        .exec();

      this.logger.log(
        `recording ${recording.id} transcribed ` +
          `(${transcript.language ?? '?'}, ${transcript.text.length} chars)`,
      );
      return true;
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);

      await this.recordings
        .updateOne(
          { _id: recording._id },
          { $set: { transcriptStatus: 'failed', transcriptError: message } },
        )
        .exec();

      this.logger.warn(
        `recording ${recording.id} transcript attempt ` +
          `${recording.transcriptAttempts} failed: ${message}`,
      );
      return false;
    }
  }
}
