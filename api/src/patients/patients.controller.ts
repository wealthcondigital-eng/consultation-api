import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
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
import type { UploadedDocument } from '@/doctors/doctors.service';

import { SaveMedicalHistoryDto } from './dto/save-medical-history.dto';
import { SavePatientProfileDto } from './dto/save-patient-profile.dto';
import { UpdatePatientDetailsDto } from './dto/update-patient-details.dto';
import { UpdatePatientSettingsDto } from './dto/update-patient-settings.dto';
import {
  PatientsService,
  type AppointmentFilter,
  type UploadedPhoto,
} from './patients.service';

/// The patient's own record.
///
/// Every route is `/me`. There is deliberately no route that names a patient by
/// id: the record is chosen by the bearer token, so the API has no shape that
/// could be asked for someone else's profile. That is the guarantee the deleted
/// Postgres RLS policy used to give, re-expressed as routing rather than as a
/// row filter.
///
/// | Method | Path                            |
/// | ------ | ------------------------------- |
/// | POST   | /patients/me                    | onboarding
/// | GET    | /patients/me                    | the account, medical record included
/// | PATCH  | /patients/me                    | the edit form
/// | GET    | /patients/me/exists             | startup routing
/// | GET    | /patients/me/dashboard          | the home screen, in one read
/// | GET    | /patients/me/appointments       | ?filter=all|upcoming|past &limit=
/// | GET    | /patients/me/medical-history    |
/// | PUT    | /patients/me/medical-history    | replaced whole
/// | GET    | /patients/me/settings           | notification preferences
/// | PATCH  | /patients/me/settings           |
/// | POST   | /patients/me/photo              | multipart, one file in `photo`
/// | GET    | /patients/me/photo              | the bytes
/// | DELETE | /patients/me/photo              |
///
/// Matches `consultation_app/lib/features/profile/data/datasources/
/// api_profile_remote_data_source.dart`, which is the contract of record.
@Controller('patients')
@UseGuards(AppJwtGuard)
export class PatientsController {
  constructor(private readonly patients: PatientsService) {}

  /// Onboarding. Idempotent — see `PatientsService.save`.
  @Post('me')
  async save(
    @AppUser() user: CurrentAppUser,
    @Body() dto: SavePatientProfileDto,
  ) {
    const patient = await this.patients.save(user, dto);
    return { patient };
  }

  /// `patient` is null when onboarding never finished. Not a 404: being signed
  /// in without a profile is an expected state the app routes on, not an error
  /// worth an exception on the client.
  @Get('me')
  async account(@AppUser() user: CurrentAppUser) {
    const patient = await this.patients.account(user);
    return { patient };
  }

  @Patch('me')
  async update(
    @AppUser() user: CurrentAppUser,
    @Body() dto: UpdatePatientDetailsDto,
  ) {
    const patient = await this.patients.update(user, dto);
    return { patient };
  }

  /// Its own route rather than a full read: the splash screen blocks on this
  /// while deciding where to open.
  @Get('me/exists')
  async exists(@AppUser() user: CurrentAppUser) {
    return { exists: await this.patients.exists(user) };
  }

  /// `GET /patients/me/dashboard` — the home screen in one read.
  ///
  /// The counterpart to `GET /doctors/me/dashboard`, and one request for the
  /// same reason: it is the screen a patient opens most, and four round trips
  /// on a phone connection is four times the wait for one view.
  @Get('me/dashboard')
  async dashboard(@AppUser() user: CurrentAppUser) {
    const dashboard = await this.patients.dashboard(user);
    return { dashboard };
  }

  /// `GET /patients/me/appointments?filter=&limit=` — their consultations.
  ///
  /// `filter` is validated here rather than in a DTO because it is one query
  /// value with three legal spellings, and an unrecognised one falls back to
  /// `all` rather than erroring: a typo in a query string should not put a
  /// failure on a list screen.
  @Get('me/appointments')
  async appointments(
    @AppUser() user: CurrentAppUser,
    @Query('filter') filter?: string,
    @Query('limit') limit?: string,
  ) {
    const appointments = await this.patients.appointments(
      user,
      toAppointmentFilter(filter),
      Number(limit) || 20,
    );

    return { appointments };
  }

  @Get('me/medical-history')
  async medicalHistory(@AppUser() user: CurrentAppUser) {
    const history = await this.patients.medicalHistory(user);
    return { history };
  }

  /// PUT rather than PATCH: the form owns every list on it, so an entry the
  /// patient deleted has to actually disappear. A merge would put it back —
  /// the same reason `PUT /doctors/me/availability` is a PUT.
  @Put('me/medical-history')
  async saveMedicalHistory(
    @AppUser() user: CurrentAppUser,
    @Body() dto: SaveMedicalHistoryDto,
  ) {
    const history = await this.patients.saveMedicalHistory(user, dto);
    return { history };
  }

  @Get('me/settings')
  async settings(@AppUser() user: CurrentAppUser) {
    const settings = await this.patients.settings(user);
    return { settings };
  }

  @Patch('me/settings')
  async updateSettings(
    @AppUser() user: CurrentAppUser,
    @Body() dto: UpdatePatientSettingsDto,
  ) {
    const settings = await this.patients.updateSettings(user, dto);
    return { settings };
  }

  /// `GET /patients/me/reports` — what the patient has uploaded, newest first.
  @Get('me/reports')
  async reports(@AppUser() user: CurrentAppUser) {
    const reports = await this.patients.reports(user);
    return { reports };
  }

  /// `POST /patients/me/reports` — multipart: one file in `report`, an optional
  /// `title` beside it.
  ///
  /// One request rather than the upload-then-file pair the doctor registration
  /// uses. That split exists because the registration form holds a file long
  /// before it is submitted; here there is no form to stay on — one tap, one
  /// report — and two requests would mean a stored file with no record pointing
  /// at it every time the second one failed.
  @Post('me/reports')
  @UseInterceptors(
    FileInterceptor('report', {
      limits: { fileSize: DocumentStorageService.maxBytes, files: 1 },
    }),
  )
  async addReport(
    @AppUser() user: CurrentAppUser,
    @Body('title') title: string | undefined,
    @UploadedFile() file: UploadedDocument | undefined,
  ) {
    const report = await this.patients.addReport(user, title ?? '', file);
    return { report };
  }

  /// `GET /patients/me/reports/:reportId/file` — the bytes.
  ///
  /// `inline`, so a phone renders the scan rather than downloading it, and
  /// `no-store` because a lab result does not belong in an intermediary's
  /// cache.
  @Get('me/reports/:reportId/file')
  async reportFile(
    @AppUser() user: CurrentAppUser,
    @Param('reportId') reportId: string,
    @Res() response: Response,
  ) {
    const stored = await this.patients.openReport(user, reportId);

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

  @Delete('me/reports/:reportId')
  @HttpCode(204)
  async removeReport(
    @AppUser() user: CurrentAppUser,
    @Param('reportId') reportId: string,
  ) {
    await this.patients.removeReport(user, reportId);
  }

  /// `POST /patients/me/photo` — multipart, one file in `photo`.
  ///
  /// Answers `{ photo_url }`, which is a path on this API and not a link into
  /// the store: a URL straight to the bytes either expires and breaks, or does
  /// not expire and is a permanent leak. Same rule as a doctor's certificate.
  @Post('me/photo')
  @UseInterceptors(
    FileInterceptor('photo', {
      // Memory, like the certificate route: the bytes go straight into GridFS
      // and never touch this machine's disk, so the limit is also the
      // per-request memory ceiling. The store checks it again for a caller that
      // did not come through here.
      limits: { fileSize: DocumentStorageService.maxBytes, files: 1 },
    }),
  )
  async savePhoto(
    @AppUser() user: CurrentAppUser,
    @UploadedFile() file: UploadedPhoto | undefined,
  ) {
    return this.patients.savePhoto(user, file);
  }

  /// `GET /patients/me/photo` — the bytes, behind the same token as the record.
  ///
  /// `no-store`, because an avatar that a shared proxy has cached is an avatar
  /// served to the next person through it. The app caches in memory for the
  /// life of the screen, which is where a private image belongs.
  ///
  /// The `:variant` parameter does not exist and never will: there is one
  /// photo, and resizing is the client's job.
  @Get('me/photo')
  async photo(@AppUser() user: CurrentAppUser, @Res() response: Response) {
    const stored = await this.patients.openPhoto(user);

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

  /// `DELETE /patients/me/account` — erases the account.
  ///
  /// Irreversible, and the app asks twice before calling it. Answers with the
  /// date the number may be used again: the app shows it, because a person who
  /// changes their mind ten minutes later is otherwise met with a refusal they
  /// cannot explain. See `PatientsService.deleteAccount` for what is erased and
  /// what deliberately is not.
  @Delete('me/account')
  async deleteAccount(@AppUser() user: CurrentAppUser) {
    return this.patients.deleteAccount(user);
  }

  @Delete('me/photo')
  async removePhoto(@AppUser() user: CurrentAppUser) {
    return this.patients.removePhoto(user);
  }
}

/// An unrecognised filter reads as "everything".
///
/// A list screen is the wrong place for a 400: the patient did not type the
/// query string, and showing them their whole history is a better answer than
/// an error message about a value they never chose.
function toAppointmentFilter(value: string | undefined): AppointmentFilter {
  return value === 'upcoming' || value === 'past' ? value : 'all';
}
