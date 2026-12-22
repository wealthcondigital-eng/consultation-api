import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import {
  AppJwtGuard,
  AppUser,
  type CurrentAppUser,
} from '@/common/auth/app-jwt.guard';

import { IntegrityCheck } from '@/integrity/integrity.interceptor';

import { ConsultationsService } from './consultations.service';
import { PostSignalDto } from './dto/post-signal.dto';
import { RateConsultationDto } from './dto/rate-consultation.dto';
import { RequestConsultationDto } from './dto/request-consultation.dto';
import { ScheduleConsultationDto } from './dto/schedule-consultation.dto';

/// Instant consultations — the flow that puts a patient and a doctor into the
/// same call.
///
/// How it runs, end to end:
///
/// 1. Patient taps Consult Now  → `POST /consultations/instant`
/// 2. Patient's screen polls    → `GET  /consultations/:id`     (every 2s)
/// 3. Doctor's app polls        → `GET  /consultations/incoming` (every 3s)
/// 4. Doctor answers            → `POST /consultations/:id/accept`
/// 5. Both open the call screen → `POST /consultations/:id/join`
/// 6. Either hangs up           → `POST /consultations/:id/end`
/// 7. Patient rates             → `POST /consultations/:id/rate`
///
/// A **booked** consultation skips the first four steps entirely:
///
/// 1. Patient picks a slot      → `POST /consultations/schedule`
/// 2. Both diaries carry it     → `GET  /doctors/me/dashboard`, the two lists
/// 3. At the time, either joins → `POST /consultations/:id/join`
///
/// There is no ring because there is nothing to answer — the appointment *is*
/// the agreement. `scheduled` is therefore not in `LIVE_STATUSES`: a doctor
/// with a Thursday appointment is not busy on Tuesday.
///
/// Polling rather than sockets or push, for the same reason the review queue
/// polls: it needs no infrastructure this project does not already run, and the
/// two apps are only ever polling while someone is actively waiting on a screen.
/// A socket would be worth it when a doctor should be woken by a call with the
/// app closed — which needs a push service, not a longer-lived connection.
///
/// Every route is scoped to the caller in the service, including the reads: the
/// response carries `channelId`, and the channel *is* the call.
@Controller('consultations')
@UseGuards(AppJwtGuard)
export class ConsultationsController {
  constructor(private readonly consultations: ConsultationsService) {}

  /// The patient asking for a doctor now.
  ///
  /// Answers immediately with whatever state it reached — `ringing` if someone
  /// was free this instant, `searching` if not. It does not wait for a doctor:
  /// the screen polls, and a request that hangs for three minutes on a socket
  /// is a request that dies with the connection.
  @Post('instant')
  @IntegrityCheck('booking_instant')
  async request(
    @AppUser() user: CurrentAppUser,
    @Body() dto: RequestConsultationDto,
  ) {
    const consultation = await this.consultations.requestInstant(user, dto);
    return { consultation };
  }

  /// The patient booking a slot with a named doctor.
  ///
  /// Declared before `:id` for the same reason the literals below are: `schedule`
  /// is not an id.
  ///
  /// Nothing is rung and nothing is matched — this writes a row in `scheduled`
  /// and answers with it. Until this route existed the booking flow ended at a
  /// confirmation screen that persisted nothing, so a patient who booked an
  /// appointment had a screenshot and the doctor had no idea.
  @Post('schedule')
  @IntegrityCheck('booking_schedule')
  async schedule(
    @AppUser() user: CurrentAppUser,
    @Body() dto: ScheduleConsultationDto,
  ) {
    const consultation = await this.consultations.schedule(user, dto);
    return { consultation };
  }

  /// The doctor's incoming-call poll, and their presence heartbeat.
  ///
  /// Declared before `:id` so the literal wins the route match — `incoming` is
  /// not an id, and Express would otherwise hand it to the one below.
  @Get('incoming')
  async incoming(@AppUser() user: CurrentAppUser) {
    const consultation = await this.consultations.incomingFor(user);
    return { consultation };
  }

  /// `GET /consultations/ice-servers` — how a call finds its way between two
  /// phones.
  ///
  /// Served rather than compiled into the app: a TURN credential inside an APK
  /// is a public credential, and swapping a relay should not need a release.
  /// Declared before `:id` so the literal wins the route match.
  @Get('ice-servers')
  iceServers(@AppUser() user: CurrentAppUser) {
    return { iceServers: this.consultations.iceServers(user) };
  }

  /// The patient's own history. Null-safe and empty for a new account.
  @Get('mine')
  async mine(@AppUser() user: CurrentAppUser, @Query('limit') limit?: string) {
    const consultations = await this.consultations.historyFor(
      user,
      Number(limit) || 20,
    );
    return { consultations };
  }

  /// Polled by whichever side is waiting. Also where a stalled request is moved
  /// on — a ring that timed out, or a search that has gone on too long.
  @Get(':id')
  async byId(@AppUser() user: CurrentAppUser, @Param('id') id: string) {
    const consultation = await this.consultations.byId(user, id);
    return { consultation };
  }

  @Post(':id/accept')
  async accept(@AppUser() user: CurrentAppUser, @Param('id') id: string) {
    const consultation = await this.consultations.accept(user, id);
    return { consultation };
  }

  @Post(':id/decline')
  async decline(@AppUser() user: CurrentAppUser, @Param('id') id: string) {
    const consultation = await this.consultations.decline(user, id);
    return { consultation };
  }

  /// The patient withdrawing before anyone answered.
  @Post(':id/cancel')
  async cancel(@AppUser() user: CurrentAppUser, @Param('id') id: string) {
    const consultation = await this.consultations.cancel(user, id);
    return { consultation };
  }

  /// Called by both sides as the call screen opens. Idempotent.
  @Post(':id/join')
  async join(@AppUser() user: CurrentAppUser, @Param('id') id: string) {
    const consultation = await this.consultations.join(user, id);
    return { consultation };
  }

  /// Called by a phone the moment its call connects. Starts the call's clock;
  /// idempotent — only the first report counts.
  @Post(':id/connected')
  async connected(@AppUser() user: CurrentAppUser, @Param('id') id: string) {
    const consultation = await this.consultations.markConnected(user, id);
    return { consultation };
  }

  @Post(':id/end')
  async end(@AppUser() user: CurrentAppUser, @Param('id') id: string) {
    const consultation = await this.consultations.end(user, id);
    return { consultation };
  }

  /// `POST /consultations/:id/signal` — one step of the WebRTC handshake.
  ///
  /// Which end of the call this is comes from the bearer token, never from the
  /// body. Both apps used to send a `sender` string to the unauthenticated
  /// `/call/*` routes, both put the doctor's id in it, and each then filtered
  /// out the other's offer as its own echo.
  @Post(':id/signal')
  async postSignal(
    @AppUser() user: CurrentAppUser,
    @Param('id') id: string,
    @Body() dto: PostSignalDto,
  ) {
    await this.consultations.postSignal(user, id, dto);
    return { ok: true };
  }

  /// `GET /consultations/:id/signal?after=<n>` — the peer's half of it.
  ///
  /// Answers with the consultation as well, so the one poll driving the call
  /// screen also reports the other side hanging up. `after` is the cursor from
  /// the previous response: candidates are delivered incrementally rather than
  /// re-sent in full every second for the length of the call.
  @Get(':id/signal')
  async readSignal(
    @AppUser() user: CurrentAppUser,
    @Param('id') id: string,
    @Query('after') after?: string,
  ) {
    return this.consultations.readSignal(user, id, Number(after) || 0);
  }

  @Post(':id/rate')
  async rate(
    @AppUser() user: CurrentAppUser,
    @Param('id') id: string,
    @Body() dto: RateConsultationDto,
  ) {
    const consultation = await this.consultations.rate(user, id, dto);
    return { consultation };
  }
}
