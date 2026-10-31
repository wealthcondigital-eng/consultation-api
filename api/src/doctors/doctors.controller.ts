import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';

import {
  AppJwtGuard,
  AppUser,
  type CurrentAppUser,
} from '@/common/auth/app-jwt.guard';
import { DocumentStorageService } from '@/documents/document-storage.service';

import {
  DoctorsService,
  type DashboardScope,
  type UploadedDocument,
} from './doctors.service';
import { SaveAvailabilityDto } from './dto/save-availability.dto';
import { SetPresenceDto } from './dto/set-presence.dto';
import { SubmitApplicationDto } from './dto/submit-application.dto';
import { UpdateFeeDto } from './dto/update-fee.dto';

/// A doctor's own registration.
///
/// The `/me` routes pick the record from the bearer token. The one route that
/// takes an id — the one the waiting screen polls — still checks ownership in
/// the service, so the id is a convenience and never an authorisation.
///
/// Matches `consultation_app/lib/features/doctor_onboarding/data/datasources/
/// api_doctor_onboarding_remote_data_source.dart`, which is the contract of
/// record.
///
/// Every route the app calls is served here. The `/me` writes create the
/// doctor's record if they have none — the fee and availability screens are
/// reachable from the home screen as well as from the post-approval wizard, so
/// a 404 there would strand a doctor on a screen with no way forward. See
/// `DoctorsService.profileFor`.
@Controller('doctors')
@UseGuards(AppJwtGuard)
export class DoctorsController {
  constructor(private readonly doctors: DoctorsService) {}

  /// `POST /doctors/me/certificate` — multipart, one file in `certificate`.
  ///
  /// Answers `{ path }`, which the app sends straight back inside the
  /// `certificate` of its application. The path is the **server's** to choose:
  /// the app used to name its own, and a storage policy had to defend against it
  /// naming another doctor's folder. Deriving the key from the bearer token
  /// removes the question rather than guarding it.
  ///
  /// Called before the application is filed, because the doctor picks the file
  /// on the form and a failed upload should stop them there rather than after
  /// they have submitted.
  @Post('me/certificate')
  @UseInterceptors(
    FileInterceptor('certificate', {
      // Multer's default store is memory, which is what is wanted here: the
      // bytes go straight into GridFS and never touch this machine's disk. The
      // limit is therefore also the per-request memory ceiling, and the service
      // checks it again for a caller that did not come through this route.
      limits: { fileSize: DocumentStorageService.maxBytes, files: 1 },
    }),
  )
  async uploadCertificate(
    @AppUser() user: CurrentAppUser,
    @UploadedFile() file: UploadedDocument | undefined,
  ) {
    return { path: await this.doctors.storeCertificate(user, file) };
  }

  @Post('me/application')
  async submit(
    @AppUser() user: CurrentAppUser,
    @Body() dto: SubmitApplicationDto,
  ) {
    const application = await this.doctors.submit(user, dto);
    return { application };
  }

  /// `application` is null when nothing was ever filed. Not a 404: a doctor who
  /// has not registered yet is an expected state the app routes on, and the
  /// startup check swallows errors but reads this.
  @Get('me/application')
  async mine(@AppUser() user: CurrentAppUser) {
    const application = await this.doctors.myApplication(user);
    return { application };
  }

  /// Polled every few seconds while the doctor waits on a decision.
  @Get('applications/:id')
  async byId(@AppUser() user: CurrentAppUser, @Param('id') id: string) {
    const application = await this.doctors.applicationById(user, id);
    return { application };
  }

  /// `GET /doctors/me/practice-setup` — what the fee screen opens on.
  ///
  /// `videoFee` is null until the doctor picks one, and the app falls back to
  /// the platform's suggestion. The fee options and the progress figure are not
  /// sent: they are presentation, and the screen already holds them.
  @Get('me/practice-setup')
  async practiceSetup(@AppUser() user: CurrentAppUser) {
    return this.doctors.practiceSetup(user);
  }

  /// `PATCH /doctors/me/fee` — one amount, applied to both consultation types.
  @Patch('me/fee')
  async saveFee(@AppUser() user: CurrentAppUser, @Body() dto: UpdateFeeDto) {
    return this.doctors.saveFee(user, dto);
  }

  @Get('me/availability')
  async availability(@AppUser() user: CurrentAppUser) {
    const availability = await this.doctors.availability(user);
    return { availability };
  }

  /// `GET /doctors/me/profile` — the doctor's own record, as they filled it in
  /// plus what the review made of it.
  ///
  /// Wider than what a patient sees of them: the registration number and the
  /// review status are on here and on nothing a patient can call.
  @Get('me/profile')
  async profile(@AppUser() user: CurrentAppUser) {
    const profile = await this.doctors.profile(user);
    return { profile };
  }

  /// `GET /doctors/me/dashboard` — the home screen in one read.
  ///
  /// Today's numbers and the calls still in front of them. One request rather
  /// than four, because it is one screen and it is the screen a doctor opens
  /// most.
  /// `scope=upcoming` (the default) carries the whole diary ahead, bookings
  /// included; `scope=today` narrows it to the calls happening now.
  @Get('me/dashboard')
  async dashboard(
    @AppUser() user: CurrentAppUser,
    @Query('scope') scope?: string,
  ) {
    const dashboard = await this.doctors.dashboard(
      user,
      scope === 'today' ? 'today' : ('upcoming' satisfies DashboardScope),
    );
    return { dashboard };
  }

  /// `PATCH /doctors/me/presence` — the online dial.
  @Patch('me/presence')
  async setPresence(
    @AppUser() user: CurrentAppUser,
    @Body() dto: SetPresenceDto,
  ) {
    return this.doctors.setPresence(user, dto);
  }

  /// `PUT /doctors/me/availability` — the whole schedule, replaced.
  ///
  /// PUT rather than PATCH because the screen owns every day and every window:
  /// a slot the doctor removed has to disappear, and a merge would quietly put
  /// it back. Answers with the saved schedule so the screen can show what was
  /// actually stored rather than what it hoped it sent.
  @Put('me/availability')
  async saveAvailability(
    @AppUser() user: CurrentAppUser,
    @Body() dto: SaveAvailabilityDto,
  ) {
    const availability = await this.doctors.saveAvailability(user, dto);
    return { availability };
  }
}
