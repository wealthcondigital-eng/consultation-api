import {
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

import type { ApplicationStatus } from '@/database/schemas/doctor.schema';
import { Admin, AdminJwtGuard, RequiresDecide, type CurrentAdmin } from '../auth/admin-jwt.guard';
import { DocumentStorageService } from '@/documents/document-storage.service';
import { DocumentUrlService } from './document-url.service';
import { toDoctorReview, toVerificationEvent } from './review.mapper';
import { ReviewService } from './review.service';

const STATUSES: ApplicationStatus[] = [
  'draft',
  'under_review',
  'changes_requested',
  'approved',
  'rejected',
];

class DecideDocumentDto {
  @IsIn(['accepted', 'rejected'], {
    message: 'Choose whether to accept or reject the document.',
  })
  decision!: 'accepted' | 'rejected';

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

class ReasonDto {
  @IsString()
  @MaxLength(300)
  reason!: string;
}

/// The nine endpoints the admin console calls.
///
/// The contract is written down on the client too — see
/// `consultation_admin/src/features/doctor-review/data/datasources/api-review-data-source.ts`.
/// Every mutation answers with the whole `{ doctor }`, because the console
/// re-renders from the response; a partial reply would leave it showing stale
/// state until the next navigation.
@Controller('admin')
@UseGuards(AdminJwtGuard)
export class ReviewController {
  constructor(
    private readonly review: ReviewService,
    private readonly documents: DocumentUrlService,
    private readonly storage: DocumentStorageService,
  ) {}

  /// Declared **before** `doctors/:doctorId`. Nest matches in declaration
  /// order, so the other way round this route would be swallowed and `summary`
  /// read as a doctor id.
  @Get('doctors/summary')
  summary() {
    return this.review.summary();
  }

  /// `GET /admin/doctors/certificates` — doctors with a certificate waiting.
  ///
  /// Declared before `doctors/:doctorId` for the same reason `summary` is.
  @Get('doctors/certificates')
  async certificateQueue() {
    const doctors = await this.review.certificateQueue();
    return { doctors: doctors.map(toDoctorReview) };
  }

  @Get('doctors')
  async queue(@Query('status') status?: string) {
    const filter = STATUSES.includes(status as ApplicationStatus)
      ? (status as ApplicationStatus)
      : undefined;

    const doctors = await this.review.queue(filter);
    return { doctors: doctors.map(toDoctorReview) };
  }

  @Get('doctors/:doctorId')
  async one(@Param('doctorId') doctorId: string) {
    const doctor = await this.review.findOne(doctorId);
    return { doctor: toDoctorReview(doctor) };
  }

  @Post('doctors/:doctorId/documents/:documentId/decision')
  @HttpCode(200)
  @RequiresDecide()
  async decideDocument(
    @Param('doctorId') doctorId: string,
    @Param('documentId') documentId: string,
    @Body() body: DecideDocumentDto,
    @Admin() admin: CurrentAdmin,
  ) {
    const doctor = await this.review.decideDocument(
      doctorId,
      documentId,
      body.decision,
      body.note,
      admin,
    );
    return { doctor: toDoctorReview(doctor) };
  }

  @Post('doctors/:doctorId/approve')
  @HttpCode(200)
  @RequiresDecide()
  async approve(@Param('doctorId') doctorId: string, @Admin() admin: CurrentAdmin) {
    const doctor = await this.review.approve(doctorId, admin);
    return { doctor: toDoctorReview(doctor) };
  }

  @Post('doctors/:doctorId/reject')
  @HttpCode(200)
  @RequiresDecide()
  async reject(
    @Param('doctorId') doctorId: string,
    @Body() body: ReasonDto,
    @Admin() admin: CurrentAdmin,
  ) {
    const doctor = await this.review.reject(doctorId, body.reason, admin);
    return { doctor: toDoctorReview(doctor) };
  }

  @Post('doctors/:doctorId/request-changes')
  @HttpCode(200)
  @RequiresDecide()
  async requestChanges(
    @Param('doctorId') doctorId: string,
    @Body() body: ReasonDto,
    @Admin() admin: CurrentAdmin,
  ) {
    const doctor = await this.review.requestChanges(doctorId, body.reason, admin);
    return { doctor: toDoctorReview(doctor) };
  }

  @Get('doctors/:doctorId/documents/:documentId/url')
  async documentUrl(
    @Param('doctorId') doctorId: string,
    @Param('documentId') documentId: string,
  ) {
    const doctor = await this.review.findOne(doctorId);
    return { url: await this.documents.urlFor(doctor, documentId) };
  }

  /// Streams one stored document back to the reviewer.
  ///
  /// What `documentUrl` points at for anything a doctor uploaded from the app.
  /// Not a redirect and not presigned: the bytes are in this cluster, so the
  /// only way to see them is through this route, and that means the admin guard
  /// is the whole access check — which is the right shape anyway. There is no
  /// link to leak, because there is no link.
  ///
  /// `inline`, so a PDF or a scan opens in the reviewer's viewer rather than
  /// landing in their downloads folder. `no-store`, because a cached
  /// certificate outlives the review it was opened for.
  @Get('doctors/:doctorId/documents/:documentId/file')
  async file(
    @Param('doctorId') doctorId: string,
    @Param('documentId') documentId: string,
    @Res() response: Response,
  ) {
    const doctor = await this.review.findOne(doctorId);

    const document = doctor.documents.find(
      (candidate) => String((candidate as unknown as { _id: unknown })._id) === documentId,
    );

    if (!document) {
      throw new NotFoundException({
        code: 'not_found',
        message: 'That document is no longer attached.',
      });
    }

    const stored = await this.storage.open(document.storageKey);

    if (!stored) {
      throw new NotFoundException({
        code: 'not_found',
        message: 'That file is no longer stored.',
      });
    }

    response
      .status(200)
      .setHeader('content-type', stored.mimeType)
      .setHeader('content-length', String(stored.sizeBytes))
      .setHeader(
        'content-disposition',
        `inline; filename="${stored.fileName.replace(/"/g, '')}"`,
      )
      .setHeader('cache-control', 'no-store')
      .setHeader('x-robots-tag', 'noindex, nofollow');

    stored.stream.pipe(response);
  }

  /// Development only — reached only while no document bucket is configured.
  /// Behind the same guard as everything else: a document preview is not less
  /// sensitive than the record it belongs to.
  @Get('doctors/:doctorId/documents/:documentId/placeholder')
  async placeholder(
    @Param('doctorId') doctorId: string,
    @Param('documentId') documentId: string,
    @Res() response: Response,
  ) {
    const doctor = await this.review.findOne(doctorId);

    response
      .status(200)
      .setHeader('content-type', 'image/svg+xml; charset=utf-8')
      .setHeader('cache-control', 'no-store')
      .setHeader('x-robots-tag', 'noindex, nofollow')
      .send(this.documents.placeholderSvg(doctor, documentId));
  }

  @Get('events')
  async events(@Query('doctorId') doctorId?: string) {
    const events = await this.review.eventsFor(doctorId);
    return { events: events.map(toVerificationEvent) };
  }

  /// `POST /admin/certificate-url` — what the Flutter admin screen calls, which
  /// still addresses a certificate by storage path rather than document id.
  @Post('certificate-url')
  @HttpCode(200)
  async certificateUrl(@Body() body: { path?: string }) {
    const key = body?.path ?? '';

    // Resolved back to the owning document rather than signing an arbitrary
    // key: a caller that can name any path can read any file in the bucket.
    const doctors = await this.review.queue();
    for (const doctor of doctors) {
      const match = doctor.documents.find((document) => document.storageKey === key);
      if (match) {
        const id = String((match as unknown as { _id: unknown })._id);
        return { url: await this.documents.urlFor(doctor, id) };
      }
    }

    return { url: '' };
  }
}
