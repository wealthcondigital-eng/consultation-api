import {
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';

import {
  AppJwtGuard,
  AppUser,
  type CurrentAppUser,
} from '@/common/auth/app-jwt.guard';
import { DocumentStorageService } from '@/documents/document-storage.service';

import {
  DoctorPracticeService,
  type DoctorAppointmentFilter,
  type EarningsPeriod,
  type UploadedPhoto,
} from './doctor-practice.service';
import { DoctorsService, type UploadedDocument } from './doctors.service';
import { SaveBankAccountDto } from './dto/save-bank-account.dto';
import { UpdateDoctorProfileDto } from './dto/update-doctor-profile.dto';
import { UpdateDoctorSettingsDto } from './dto/update-doctor-settings.dto';

/// A doctor's practice: the settings and the records that are theirs to manage
/// once they are approved.
///
/// Every route is `/doctors/me/*`, chosen by the bearer token. The one that
/// takes an id — a single patient's history — is still scoped to the pair in
/// the service, so the id is a convenience and never an authorisation.
///
/// | Method | Path                              |
/// | ------ | --------------------------------- |
/// | PATCH  | /doctors/me/profile               | the editable fields
/// | POST   | /doctors/me/photo                 | multipart, one file in `photo`
/// | GET    | /doctors/me/photo                 | the bytes
/// | DELETE | /doctors/me/photo                 |
/// | GET    | /doctors/me/patients              | ?search= &limit=
/// | GET    | /doctors/me/patients/:id          | one patient, with this doctor
/// | GET    | /doctors/me/appointments          | ?filter=all|upcoming|past
/// | GET    | /doctors/me/earnings              | ?period=today|week|month|all
/// | GET    | /doctors/me/bank-account          | masked
/// | PUT    | /doctors/me/bank-account          |
/// | GET    | /doctors/me/documents             | with each review decision
/// | POST   | /doctors/me/certificates          | multipart: `certificate` + `title`
/// | DELETE | /doctors/me/certificates/:id      |
/// | GET    | /doctors/me/settings              |
/// | PATCH  | /doctors/me/settings              |
///
/// Registered **after** `DoctorsController` and **before**
/// `DoctorDirectoryController`, so the literal `/me/*` segments match before
/// the directory's `:id` gets a chance at them.
@Controller('doctors')
@UseGuards(AppJwtGuard)
export class DoctorPracticeController {
  constructor(
    private readonly practice: DoctorPracticeService,
    /// Only for the profile mapping. `PATCH` answers with the whole profile so
    /// the screen renders what was actually stored, and re-deriving that shape
    /// here would be a second copy of it to keep in step.
    private readonly doctors: DoctorsService,
  ) {}

  @Patch('me/profile')
  async updateProfile(
    @AppUser() user: CurrentAppUser,
    @Body() dto: UpdateDoctorProfileDto,
  ) {
    await this.practice.updateProfile(user, dto);

    const profile = await this.doctors.profile(user);
    return { profile };
  }

  /// `POST /doctors/me/photo` — multipart, one file in `photo`.
  @Post('me/photo')
  @UseInterceptors(
    FileInterceptor('photo', {
      limits: { fileSize: DocumentStorageService.maxBytes, files: 1 },
    }),
  )
  async savePhoto(
    @AppUser() user: CurrentAppUser,
    @UploadedFile() file: UploadedPhoto | undefined,
  ) {
    return this.practice.savePhoto(user, file);
  }

  /// `no-store`, because an avatar a shared proxy has cached is an avatar
  /// served to the next person through it.
  @Get('me/photo')
  async photo(@AppUser() user: CurrentAppUser, @Res() response: Response) {
    const stored = await this.practice.openPhoto(user);

    if (!stored) {
      throw new NotFoundException({
        code: 'photo_missing',
        message: 'You have not added a photo yet.',
      });
    }

    response
      .status(200)
      .setHeader('content-type', stored.mimeType)
      .setHeader('content-length', String(stored.sizeBytes))
      .setHeader('cache-control', 'no-store')
      .setHeader('x-robots-tag', 'noindex, nofollow');

    stored.stream.pipe(response);
  }

  @Delete('me/photo')
  async removePhoto(@AppUser() user: CurrentAppUser) {
    return this.practice.removePhoto(user);
  }

  @Get('me/patients')
  async patients(
    @AppUser() user: CurrentAppUser,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
  ) {
    const patients = await this.practice.patients(
      user,
      search,
      Number(limit) || 50,
    );

    return { patients };
  }

  /// `no-store`, for the same reason the doctor's own photo is: a patient's
  /// face cached in a shared proxy is a patient's face served to whoever comes
  /// through it next.
  @Get('me/patients/:patientId/photo')
  async patientPhoto(
    @AppUser() user: CurrentAppUser,
    @Param('patientId') patientId: string,
    @Res() response: Response,
  ) {
    const stored = await this.practice.openPatientPhoto(user, patientId);

    if (!stored) {
      throw new NotFoundException({
        code: 'photo_missing',
        message: 'That patient has not added a photo.',
      });
    }

    response
      .status(200)
      .setHeader('content-type', stored.mimeType)
      .setHeader('content-length', String(stored.sizeBytes))
      .setHeader('cache-control', 'no-store')
      .setHeader('x-robots-tag', 'noindex, nofollow');

    stored.stream.pipe(response);
  }

  /// `GET /doctors/me/reviews?limit=` — what patients said, named.
  ///
  /// Separate from `/doctors/:id/reviews`, which serves the directory and names
  /// nobody. Both read the same consultation rows; they differ in who is
  /// allowed to know who wrote them. See `PracticeReviewJson`.
  @Get('me/reviews')
  async reviews(
    @AppUser() user: CurrentAppUser,
    @Query('limit') limit?: string,
  ) {
    const reviews = await this.practice.reviews(user, Number(limit) || 50);
    return { reviews };
  }

  @Get('me/patients/:patientId')
  async patient(
    @AppUser() user: CurrentAppUser,
    @Param('patientId') patientId: string,
  ) {
    return this.practice.patientHistory(user, patientId);
  }

  /// `GET /doctors/me/appointments?filter=&limit=` — the doctor's history.
  ///
  /// The dashboard carries only what is live, which is what a doctor mid-shift
  /// needs. This is the record they look back over.
  @Get('me/appointments')
  async appointments(
    @AppUser() user: CurrentAppUser,
    @Query('filter') filter?: string,
    @Query('limit') limit?: string,
  ) {
    const appointments = await this.practice.appointments(
      user,
      toAppointmentFilter(filter),
      Number(limit) || 20,
    );

    return { appointments };
  }

  /// `GET /doctors/me/earnings?period=` — gross only, and the field comment on
  /// `DoctorEarningsJson.gross` says why there is no `net`.
  ///
  /// An unrecognised period falls back to the month rather than erroring: the
  /// doctor did not type the query string, and a figure is a better answer than
  /// a message about a value they never chose.
  @Get('me/earnings')
  async earnings(
    @AppUser() user: CurrentAppUser,
    @Query('period') period?: string,
  ) {
    const earnings = await this.practice.earnings(user, toPeriod(period));
    return { earnings };
  }

  @Get('me/bank-account')
  async bankAccount(@AppUser() user: CurrentAppUser) {
    const bankAccount = await this.practice.bankAccount(user);
    return { bankAccount };
  }

  /// PUT rather than PATCH: an account is one destination, and merging half a
  /// new account over half an old one is how money goes to the wrong place.
  @Put('me/bank-account')
  async saveBankAccount(
    @AppUser() user: CurrentAppUser,
    @Body() dto: SaveBankAccountDto,
  ) {
    const bankAccount = await this.practice.saveBankAccount(user, dto);
    return { bankAccount };
  }

  @Get('me/documents')
  async documents(@AppUser() user: CurrentAppUser) {
    const documents = await this.practice.documents(user);
    return { documents };
  }

  /// `GET /doctors/me/documents/:documentId/file` — the doctor's own paperwork,
  /// as bytes.
  ///
  /// `inline`, so a phone renders the scan rather than downloading it, and
  /// `no-store` because a certificate is identity paperwork and does not belong
  /// in an intermediary's cache.
  @Get('me/documents/:documentId/file')
  async documentFile(
    @AppUser() user: CurrentAppUser,
    @Param('documentId') documentId: string,
    @Res() response: Response,
  ) {
    const stored = await this.practice.openDocument(user, documentId);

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

  /// `POST /doctors/me/certificates` — multipart: one file in `certificate`,
  /// one `title` field alongside it.
  ///
  /// Multipart rather than the two-step upload-then-file dance the registration
  /// uses. That split exists because the registration form collects the file
  /// long before it is submitted and a failed upload should stop the doctor at
  /// the field; here there is no form to stay on — one tap, one document — and
  /// two requests would mean a stored file with no record pointing at it every
  /// time the second one failed.
  ///
  /// Answers with the stored document, `decision: 'pending'`. It shows on the
  /// doctor's own credentials screen immediately and reaches patients only once
  /// a reviewer accepts it.
  @Post('me/certificates')
  @UseInterceptors(
    FileInterceptor('certificate', {
      limits: { fileSize: DocumentStorageService.maxBytes, files: 1 },
    }),
  )
  async addCertificate(
    @AppUser() user: CurrentAppUser,
    @Body('title') title: string | undefined,
    @UploadedFile() file: UploadedDocument | undefined,
  ) {
    const document = await this.practice.addCertificate(
      user,
      title ?? '',
      file,
    );

    return { document };
  }

  /// `DELETE /doctors/me/certificates/:id` — withdraws one the doctor added.
  ///
  /// Only their own additions. The registration's own paperwork is what the
  /// approval rests on, and the service refuses to remove it.
  @Delete('me/certificates/:id')
  async removeCertificate(
    @AppUser() user: CurrentAppUser,
    @Param('id') id: string,
  ) {
    await this.practice.removeCertificate(user, id);
    return { ok: true };
  }

  @Get('me/settings')
  async settings(@AppUser() user: CurrentAppUser) {
    const settings = await this.practice.settings(user);
    return { settings };
  }

  @Patch('me/settings')
  async updateSettings(
    @AppUser() user: CurrentAppUser,
    @Body() dto: UpdateDoctorSettingsDto,
  ) {
    const settings = await this.practice.updateSettings(user, dto);
    return { settings };
  }
}

/// An unrecognised filter reads as "everything" — the doctor did not type the
/// query string, and their whole history is a better answer than an error about
/// a value they never chose.
function toAppointmentFilter(
  value: string | undefined,
): DoctorAppointmentFilter {
  return value === 'upcoming' || value === 'past' ? value : 'all';
}

function toPeriod(value: string | undefined): EarningsPeriod {
  return value === 'today' || value === 'week' || value === 'all'
    ? value
    : 'month';
}
