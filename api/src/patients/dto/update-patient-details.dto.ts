import {
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

import {
  BLOOD_GROUPS,
  GENDERS,
  type BloodGroup,
  type Gender,
} from '@/database/schemas/patient.schema';

/// The edit-form write, from `PatientDetailsPayload`.
///
/// Narrower than the profile DTO on purpose. The phone number is not here and
/// never will be: it belongs to the verified session, so an edit form has no
/// business proposing a new one. Neither are the consent stamps — they are
/// append-only, and an edit that rewrote them would destroy the record of when
/// consent was actually given.
///
/// `updated_at` arrives in the payload and is deliberately not declared:
/// `whitelist: true` strips it, and Mongoose's own `timestamps` option sets the
/// real value. A client-supplied modification time is not one to trust.
export class UpdatePatientDetailsDto {
  @IsString()
  @MinLength(3, { message: 'Please enter your full name.' })
  @MaxLength(120)
  full_name!: string;

  /// Null clears the field. `ValidateIf` is what lets null through while still
  /// rejecting a non-empty value that is not an address.
  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @IsEmail({}, { message: 'Please enter a valid email address.' })
  @MaxLength(254)
  email?: string | null;

  /// A calendar day, `YYYY-MM-DD`. Not ISO-8601 generally: the column stores a
  /// day, and accepting a timestamp would invite a timezone to shift it.
  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'Please enter a valid date of birth.',
  })
  date_of_birth?: string | null;

  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @IsIn([...GENDERS], { message: 'Please choose a valid option.' })
  gender?: Gender | null;

  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @IsIn([...BLOOD_GROUPS], { message: 'Please choose a valid blood group.' })
  blood_group?: BloodGroup | null;
}
