import { Injectable } from '@nestjs/common';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import ffmpegPath from 'ffmpeg-static';

import type {
  CallRecordingDoc,
  TranscriptSegment,
} from '@/database/schemas/call-recording.schema';

import { RecordingStorageService } from './recording-storage.service';

export interface Transcript {
  text: string;
  language: string | null;
  segments: TranscriptSegment[];
}

/// Audio types Whisper takes as they are, by the extension it judges them on.
/// Anything else — and every video — goes through ffmpeg first.
const DIRECT_UPLOAD: Record<string, string> = {
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/flac': 'flac',
};

/// Where `scripts/setup-whisper.sh` installs whisper.cpp and its model.
const WHISPER_ROOT = '/srv/consultation/whisper';

/// Turns a ready recording into text with Whisper.
///
/// **On this server first, for free.** whisper.cpp and its "small" model,
/// installed by `scripts/setup-whisper.sh`, run here: nothing leaves the
/// machine and nothing is billed. It runs at the lowest CPU priority on one
/// core (`WHISPER_THREADS`), so the API and calls always come first and a
/// transcript simply takes longer when the server is busy.
///
/// OpenAI's hosted Whisper is the fallback, used only when the local install
/// is missing and `OPENAI_API_KEY` is set. With neither it is not
/// `configured`, and `TranscriptWorker` marks recordings `unavailable`.
@Injectable()
export class TranscriptionService {
  /// Whisper refuses uploads over 25 MB; one megabyte of headroom for the
  /// multipart framing.
  static readonly maxUploadBytes = 24 * 1024 * 1024;

  private readonly apiKey = process.env.OPENAI_API_KEY?.trim() || null;

  /// Overridable so a test can point it at a local fake.
  private readonly baseUrl = (
    process.env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1'
  ).replace(/\/+$/, '');

  private readonly whisperBin =
    process.env.WHISPER_BIN?.trim() || `${WHISPER_ROOT}/bin/whisper-cli`;

  private readonly whisperModel =
    process.env.WHISPER_MODEL?.trim() ||
    `${WHISPER_ROOT}/models/ggml-small-q5_1.bin`;

  /// One core of the server's two, so the other is always free for the API.
  private readonly whisperThreads = Math.max(
    1,
    Number(process.env.WHISPER_THREADS) || 1,
  );

  constructor(private readonly storage: RecordingStorageService) {}

  /// Which engine will run: `local`, `openai`, or null for none.
  get engine(): 'local' | 'openai' | null {
    if (existsSync(this.whisperBin) && existsSync(this.whisperModel)) {
      return 'local';
    }
    return this.apiKey ? 'openai' : null;
  }

  get configured(): boolean {
    return this.engine != null;
  }

  async transcribe(recording: CallRecordingDoc): Promise<Transcript> {
    const engine = this.engine;
    if (engine == null) {
      throw new Error('no transcription engine: install whisper or set OPENAI_API_KEY');
    }
    if (engine === 'local') return this.transcribeLocally(recording);

    const opened = recording.storageKey
      ? await this.storage.open(recording.storageKey)
      : null;
    if (!opened) throw new Error('the recording file is missing');

    const base = path.join(tmpdir(), `transcript-${recording.id}-${randomUUID()}`);
    const mimeType = recording.mimeType.toLowerCase();
    const directExt = DIRECT_UPLOAD[mimeType];
    const source = `${base}.src`;
    const converted = `${base}.ogg`;

    try {
      await pipeline(opened.stream, createWriteStream(source));

      let upload = { file: source, name: `audio.${directExt}`, type: mimeType };

      // Video is mostly picture; a long audio file can still be over the
      // limit. Both become mono 16 kHz Opus — what Whisper resamples to
      // anyway — at about 11 MB an hour.
      if (!directExt || opened.length > TranscriptionService.maxUploadBytes) {
        await extractAudio(source, converted);
        upload = { file: converted, name: 'audio.ogg', type: 'audio/ogg' };
      }

      const { size } = await stat(upload.file);
      if (size > TranscriptionService.maxUploadBytes) {
        throw new Error(`audio is ${size} bytes, over Whisper's 25 MB limit`);
      }

      return await this.post(upload);
    } finally {
      await rm(source, { force: true });
      await rm(converted, { force: true });
    }
  }

  /// whisper.cpp on this machine: the recording's audio as 16 kHz mono WAV
  /// (what whisper.cpp reads), then `whisper-cli` writing JSON beside it.
  private async transcribeLocally(
    recording: CallRecordingDoc,
  ): Promise<Transcript> {
    const opened = recording.storageKey
      ? await this.storage.open(recording.storageKey)
      : null;
    if (!opened) throw new Error('the recording file is missing');

    const base = path.join(tmpdir(), `whisper-${recording.id}-${randomUUID()}`);
    const source = `${base}.src`;
    const wav = `${base}.wav`;
    const json = `${base}.json`;

    try {
      await pipeline(opened.stream, createWriteStream(source));
      await runFfmpeg(
        ['-i', source, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav],
        10 * 60_000,
      );

      // Generous: on one low-priority core the small model runs at very
      // roughly two to three times the length of the call.
      const seconds = Math.max(recording.durationSeconds || 0, 60);
      const timeoutMs = Math.max(30 * 60_000, seconds * 6 * 1000);

      const args = [
        '-m', this.whisperModel,
        '-f', wav,
        '-t', String(this.whisperThreads),
        // Whatever is spoken — Hindi, English, Telugu, a mix — detect it,
        // and write the transcript in English (`-tr`: Whisper's translate
        // task). Without it the text came out in the spoken language, and
        // often in the wrong script.
        '-l', 'auto',
        '-tr',
        '--prompt', 'Medical consultation between a doctor and a patient.',
        '-oj', '-of', base,
        '-np',
      ];

      // Lowest priority, so a busy API always wins the CPU.
      if (process.platform === 'win32') {
        await runProcess(this.whisperBin, args, timeoutMs);
      } else {
        await runProcess('nice', ['-n', '19', this.whisperBin, ...args], timeoutMs);
      }

      return parseWhisperJson(await readFile(json, 'utf8'));
    } finally {
      await rm(source, { force: true });
      await rm(wav, { force: true });
      await rm(json, { force: true });
    }
  }

  private async post(upload: {
    file: string;
    name: string;
    type: string;
  }): Promise<Transcript> {
    const form = new FormData();
    form.append(
      'file',
      new Blob([await readFile(upload.file)], { type: upload.type }),
      upload.name,
    );
    form.append('model', 'whisper-1');
    form.append('response_format', 'verbose_json');
    // The prompt only nudges vocabulary. English, as the output is.
    form.append('prompt', 'Medical consultation between a doctor and a patient.');

    // Translations, not transcriptions: the text comes back in English
    // whatever language the call was in.
    const response = await fetch(`${this.baseUrl}/audio/translations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(10 * 60_000),
    });

    if (!response.ok) {
      const body = (await response.text().catch(() => '')).slice(0, 300);
      throw new Error(`OpenAI answered ${response.status}: ${body}`);
    }

    const json = (await response.json()) as {
      text?: string;
      language?: string;
      segments?: { start?: number; end?: number; text?: string }[];
    };

    return {
      text: (json.text ?? '').trim(),
      language: json.language || null,
      segments: (json.segments ?? [])
        .map((segment) => ({
          start: Number(segment.start) || 0,
          end: Number(segment.end) || 0,
          text: (segment.text ?? '').trim(),
        }))
        .filter((segment) => segment.text),
    };
  }
}

/// Writes [input]'s audio to [output] as mono 16 kHz Opus at 24 kbit/s.
function extractAudio(input: string, output: string): Promise<void> {
  return runFfmpeg(
    ['-i', input, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libopus', '-b:a', '24k', output],
    10 * 60_000,
  );
}

function runFfmpeg(args: string[], timeoutMs: number): Promise<void> {
  if (!ffmpegPath) {
    return Promise.reject(new Error('ffmpeg-static has no binary for this platform'));
  }
  return runProcess(
    ffmpegPath as string,
    ['-hide_banner', '-loglevel', 'error', '-y', ...args],
    timeoutMs,
  );
}

/// Runs [command], failing with the tail of its stderr. Killed after
/// [timeoutMs]: a wedged process must not hold the worker forever.
function runProcess(command: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });

    let stderr = '';
    child.stderr.on('data', (data: Buffer) => {
      stderr = (stderr + data.toString()).slice(-500);
    });

    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);

    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(command)} exited ${code}: ${stderr.trim()}`));
    });
  });
}

/// What `whisper-cli -oj` writes: `{result: {language}, transcription:
/// [{offsets: {from, to} (ms), text}]}`, as a [Transcript].
export function parseWhisperJson(raw: string): Transcript {
  const output = JSON.parse(raw) as {
    result?: { language?: string };
    transcription?: {
      offsets?: { from?: number; to?: number };
      text?: string;
    }[];
  };

  const segments = (output.transcription ?? [])
    .map((row) => ({
      start: (Number(row.offsets?.from) || 0) / 1000,
      end: (Number(row.offsets?.to) || 0) / 1000,
      text: (row.text ?? '').trim(),
    }))
    // whisper.cpp marks silence and noise like this; not words anybody said.
    .filter((row) => row.text && !/^\[.*\]$|^\(.*\)$/.test(row.text));

  return {
    text: segments.map((row) => row.text).join(' ').trim(),
    language: languageName(output.result?.language),
    segments,
  };
}

/// whisper.cpp reports `hi`, `en`; the app shows the name, as OpenAI gives it.
function languageName(code: string | undefined): string | null {
  if (!code) return null;
  const names: Record<string, string> = {
    hi: 'hindi', en: 'english', bn: 'bengali', mr: 'marathi', ta: 'tamil',
    te: 'telugu', gu: 'gujarati', kn: 'kannada', ml: 'malayalam', pa: 'punjabi',
    ur: 'urdu',
  };
  return names[code] ?? code;
}
