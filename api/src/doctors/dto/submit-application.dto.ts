import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

/// Mirrors `DoctorCredentials`, `BankAccount` and `MedicalCertificate` in the
/// Flutter app. The rules repeat the client's deliberately: the form checks
/// them so the doctor gets an error next to the field, and the API checks them
/// because a client-side check is a courtesy, not a constraint.

export class CertificateRefDto {
  /// The object key the upload endpoint returned. Chosen by the server, never
  /// by the app — the app naming its own storage path is exactly what the old
  /// Supabase storage policy had to defend against.
  @IsString()
  @IsNotEmpty()
  path!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name!: string;

  @IsInt()
  @Min(1)
  sizeBytes!: number;

  @IsIn(['scan', 'gallery'])
  source!: 'scan' | 'gallery';
}

export class BankAccountDto {
  @IsString()
  @IsNotEmpty({ message: 'Enter your bank name.' })
  @MaxLength(120)
  bankName!: string;

  @IsString()
  @IsNotEmpty({ message: 'Enter the name on the account.' })
  @MaxLength(120)
  accountHolderName!: string;

  @Matches(/^\d{9,18}$/, {
    message: 'An account number is 9 to 18 digits.',
  })
  accountNumber!: string;

  @Matches(/^[A-Za-z0-9]{6,15}$/, {
    message: 'That code does not look right.',
  })
  routingCode!: string;

  @IsOptional()
  @Matches(/^[A-Za-z0-9.\-_]{2,}@[A-Za-z]{2,}$/, {
    message: 'A UPI ID looks like name@bank.',
  })
  upiId?: string | null;
}

export class SubmitApplicationDto {
  @IsString()
  @MinLength(3, { message: 'That name looks too short.' })
  @MaxLength(120)
  fullName!: string;

  @IsString()
  @IsNotEmpty({ message: 'Choose your medical degree.' })
  @MaxLength(120)
  medicalDegree!: string;

  @Matches(/^[A-Za-z0-9\-/]{4,}$/, {
    message: 'Letters, numbers and hyphens only, at least four characters.',
  })
  @MaxLength(60)
  registrationNumber!: string;

  @IsString()
  @IsNotEmpty({ message: 'Choose your speciality.' })
  @MaxLength(120)
  specialty!: string;

  /// What the doctor can consult in. Optional so an application from an app
  /// that predates the field still goes through; the current app requires one.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12, { message: 'Pick up to twelve languages.' })
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  languages?: string[];

  @IsString()
  @IsNotEmpty({ message: 'Choose your state.' })
  @MaxLength(120)
  state!: string;

  @IsString()
  @IsNotEmpty({ message: 'Choose your city.' })
  @MaxLength(120)
  city!: string;

  @IsInt()
  @Min(0)
  @Max(70, { message: 'Please enter a valid number of years.' })
  yearsOfExperience!: number;

  /// Which fields were read off the certificate rather than typed. Drives the
  /// ticks in the form and tells a reviewer what to look at hardest.
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  verifiedFields?: string[];

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => CertificateRefDto)
  certificate?: CertificateRefDto | null;

  /// Nested, and stored in its own collection. The account number must not come
  /// back with an ordinary read of the doctor's profile, which administrators
  /// can see.
  @IsObject()
  @ValidateNested()
  @Type(() => BankAccountDto)
  bankAccount!: BankAccountDto;
}
