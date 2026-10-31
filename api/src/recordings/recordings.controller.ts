import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';

import {
  AppJwtGuard,
  AppUser,
  type CurrentAppUser,
} from '@/common/auth/app-jwt.guard';

import { CreateRecordingDto } from './dto/create-recording.dto';
import { RecordingsService } from './recordings.service';

/// Call recordings. The patient's phone uploads; both parties list and play.
///
/// | Method | Path                          |
/// | ------ | ----------------------------- |
/// | POST   | /recordings                   | start (or resume) an upload
/// | PUT    | /recordings/:id/chunks/:index | one part, raw octet-stream body
/// | POST   | /recordings/:id/complete      | join the parts
/// | GET    | /recordings                   | ?with=<userId>
/// | GET    | /recordings/:id/stream        | the bytes, with Range support
@Controller('recordings')
@UseGuards(AppJwtGuard)
export class RecordingsController {
  constructor(private readonly recordings: RecordingsService) {}

  @Post()
  async create(@AppUser() user: CurrentAppUser, @Body() dto: CreateRecordingDto) {
    return this.recordings.create(user, dto);
  }

  /// The body is read off the request rather than through `@Body()`: it is a
  /// Buffer from the raw parser `RecordingsModule` mounts on this route alone,
  /// and the global ValidationPipe would try to turn it into a class.
  @Put(':id/chunks/:index')
  async putChunk(
    @AppUser() user: CurrentAppUser,
    @Param('id') id: string,
    @Param('index') index: string,
    @Req() request: Request,
  ) {
    return this.recordings.putChunk(user, id, Number(index), request.body);
  }

  @Post(':id/complete')
  @HttpCode(200)
  async complete(@AppUser() user: CurrentAppUser, @Param('id') id: string) {
    return this.recordings.complete(user, id);
  }

  @Get()
  async list(@AppUser() user: CurrentAppUser, @Query('with') withUserId?: string) {
    const recordings = await this.recordings.list(user, withUserId?.trim() || undefined);
    return { recordings };
  }

  /// Range support is what lets a phone's video player seek without first
  /// downloading the whole call. `no-store` for the same reason a photo is:
  /// a consultation cached by a shared proxy is served to whoever comes next.
  @Get(':id/stream')
  async stream(
    @AppUser() user: CurrentAppUser,
    @Param('id') id: string,
    @Headers('range') rangeHeader: string | undefined,
    @Res() response: Response,
  ) {
    const recording = await this.recordings.playable(user, id);
    const total = recording.sizeBytes;

    response
      .setHeader('accept-ranges', 'bytes')
      .setHeader('content-type', recording.mimeType)
      .setHeader('cache-control', 'no-store')
      .setHeader('x-robots-tag', 'noindex, nofollow');

    const range = rangeHeader ? parseRange(rangeHeader, total) : undefined;

    if (range === null) {
      response.status(416).setHeader('content-range', `bytes */${total}`).end();
      return;
    }

    const opened = await this.recordings.open(recording, range);

    if (!opened) {
      // The row says ready and the file has gone — answered as missing rather
      // than as a 500 the player would retry forever.
      response.removeHeader('content-type');
      response.status(404).json({
        message: 'That recording no longer exists.',
        error: { code: 'recording_missing', message: 'That recording no longer exists.' },
      });
      return;
    }

    if (range) {
      response
        .status(206)
        .setHeader('content-range', `bytes ${range.start}-${range.end}/${total}`)
        .setHeader('content-length', String(range.end - range.start + 1));
    } else {
      response.status(200).setHeader('content-length', String(total));
    }

    opened.stream.on('error', () => response.destroy());
    opened.stream.pipe(response);
  }
}

/// The first range of a `bytes=` header, inclusive at both ends, clamped to
/// the file. Undefined for a header this route ignores (not `bytes=`, which
/// RFC 9110 says to answer with the whole file); null for one that cannot be
/// satisfied, which is a 416.
function parseRange(
  header: string,
  total: number,
): { start: number; end: number } | null | undefined {
  const match = /^bytes=\s*(\d*)\s*-\s*(\d*)/i.exec(header.trim());
  if (!match) return undefined;

  const [, from, to] = match;
  let start: number;
  let end: number;

  if (from === '' && to === '') return undefined;

  if (from === '') {
    // `bytes=-500`: the last 500 bytes.
    const suffix = Number(to);
    if (suffix === 0) return null;
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(from);
    end = to === '' ? total - 1 : Math.min(Number(to), total - 1);
  }

  if (start >= total || start > end) return null;
  return { start, end };
}
