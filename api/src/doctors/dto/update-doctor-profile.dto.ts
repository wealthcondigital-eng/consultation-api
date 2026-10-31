import {
  ArrayMaxSize,
  IsArray,
  IsEmail,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';

/// `PATCH /doctors/me/profile` — the doctor editing their own record.
///
/// What is **not** here is the point of the file. The registration number, the
/// medical degree and the specialty were read off a certificate a reviewer
/// accepted, and letting an approved doctor rewrite them afterwards would make
/// the approval meaningless — the console approved a named person holding a
/// named qualification, not a row that can later say something else. Those
/// three change by filing a correction, which puts the record back through
/// review; `SubmitApplicationDto` is that route.
///
/// What is here is everything a doctor can change without invalidating a
/// decision somebody is accountable for: how to reach them, where they
/// practise, what they can consult in, and what they say about themselves.
///
/// Every field optional, and absence means "leave it alone", so a screen that
/// edits one row does not have to resend the rest.
export class UpdateDoctorProfileDto {
  @IsOptional()
  @IsString()
  @MinLength(3, { message: 'Please enter your full name.' })
  @MaxLength(120)
  fullName?: string;

  /// Null clears it. `ValidateIf` is what lets null through while still
  /// rejecting a non-empty value that is not an address.
  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @IsEmail({}, { message: 'Please enter a valid email address.' })
  @MaxLength(254)
  email?: string | null;

  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @IsString()
  @MaxLength(80)
  state?: string | null;

  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @IsString()
  @MaxLength(80)
  city?: string | null;

  /// Years in practice. A doctor's own count, and it does move — one more year
  /// passes every year, and nobody should have to re-file an application for
  /// that.
  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @IsInt({ message: 'Enter your years of experience as a whole number.' })
  @Min(0, { message: 'Years of experience cannot be negative.' })
  @Max(70, { message: 'Please check your years of experience.' })
  yearsOfExperience?: number | null;

  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @IsString()
  @MaxLength(600, { message: 'Please keep your bio under 600 characters.' })
  bio?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12, { message: 'Pick up to twelve languages.' })
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  languages?: string[];
}
