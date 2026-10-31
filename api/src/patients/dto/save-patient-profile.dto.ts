import {
  IsIn,
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

import { GENDERS, type Gender } from '@/database/schemas/patient.schema';

/// The onboarding write. Keys are snake_case because that is what
/// `PatientProfilePayload` in the Flutter app produces — see the note on
/// `Patient`.
///
/// Absent by design: `id` and `phone`. Both come off the verified session
/// server-side, which is what stops a patient writing a record keyed to someone
/// else. A body that carries them has them stripped by the global
/// `ValidationPipe` (`whitelist: true`) rather than honoured.
export class SavePatientProfileDto {
  @IsString()
  @MinLength(3, { message: 'Please enter your full name.' })
  @MaxLength(120)
  full_name!: string;

  /// Onboarding asks an age, not a date of birth.
  @IsInt()
  @Min(0)
  @Max(130, { message: 'Please enter a valid age.' })
  reported_age!: number;

  /// When that age was reported, so it can be aged forward later.
  @IsISO8601()
  reported_age_at!: string;

  /// The calendar day the app's onboarding now asks for. Optional so an older
  /// app, which only sends the age, still signs up.
  @IsOptional()
  @IsISO8601({}, { message: 'Please enter a valid date of birth.' })
  date_of_birth?: string | null;

  @IsOptional()
  @IsIn([...GENDERS], { message: 'Please choose a valid option.' })
  gender?: Gender | null;

  /// Required, and required as timestamps rather than booleans: under the DPDP
  /// Act 2023 the record has to say *when* consent was given. A profile that
  /// arrives without them is rejected rather than stored unconsented — the app
  /// blocks submission too, but a client-side check is not a legal record.
  @IsISO8601({}, { message: 'Consent is required to create a profile.' })
  data_processing_consent_at!: string;

  @IsISO8601({}, { message: 'The terms must be accepted to create a profile.' })
  terms_accepted_at!: string;
}
