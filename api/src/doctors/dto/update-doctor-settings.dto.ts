import { IsBoolean, IsOptional } from 'class-validator';

/// `PATCH /doctors/me/settings`.
///
/// Every field optional, and absence means "leave it alone". A screen with four
/// switches sends the one that moved; sending all four would let a stale screen
/// undo a change made on another device.
///
/// `newConsultations` is not decoration. `ConsultationsService` reads it when
/// choosing who to ring, so a doctor who turns it off stops being offered
/// calls — which is what the switch says it does.
export class UpdateDoctorSettingsDto {
  @IsOptional()
  @IsBoolean()
  newConsultations?: boolean;

  @IsOptional()
  @IsBoolean()
  chatMessages?: boolean;

  @IsOptional()
  @IsBoolean()
  payouts?: boolean;

  @IsOptional()
  @IsBoolean()
  platformUpdates?: boolean;
}
