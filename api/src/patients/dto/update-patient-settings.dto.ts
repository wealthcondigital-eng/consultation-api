import { IsBoolean, IsOptional } from 'class-validator';

/// `PATCH /patients/me/settings`.
///
/// Every field optional, and absence means "leave it alone". A settings screen
/// with four switches sends the one that moved; sending all four would make a
/// stale screen able to undo a change made on another device.
export class UpdatePatientSettingsDto {
  @IsOptional()
  @IsBoolean()
  consultationReminders?: boolean;

  @IsOptional()
  @IsBoolean()
  chatMessages?: boolean;

  @IsOptional()
  @IsBoolean()
  promotions?: boolean;

  @IsOptional()
  @IsBoolean()
  emailUpdates?: boolean;
}
