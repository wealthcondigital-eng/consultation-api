import {
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

/// `PUT /doctors/me/bank-account` — where the doctor's fees are paid.
///
/// The same four fields the onboarding form collects, so a doctor can correct a
/// typo in an account number without re-filing their whole registration. PUT
/// rather than PATCH: an account is one destination, and merging half a new
/// account over half an old one is how money goes to the wrong place.
///
/// The patterns are India's, because the platform is: an IFSC is four letters,
/// a zero and six alphanumerics, and an account number is nine to eighteen
/// digits. Both are checked here rather than only in the app, since the app is
/// not the only thing that can reach this route.
export class SaveBankAccountDto {
  @IsString()
  @MinLength(2, { message: 'Enter the name of your bank.' })
  @MaxLength(120)
  bankName!: string;

  @IsString()
  @MinLength(2, { message: 'Enter the name on the account.' })
  @MaxLength(120)
  accountHolderName!: string;

  @Matches(/^\d{9,18}$/, {
    message: 'An account number is 9 to 18 digits.',
  })
  accountNumber!: string;

  @Matches(/^[A-Za-z]{4}0[A-Za-z0-9]{6}$/, {
    message: 'That does not look like an IFSC code.',
  })
  routingCode!: string;

  /// Optional. Null or absent clears it — a doctor who removed their UPI id
  /// should not keep being paid to it.
  @IsOptional()
  @ValidateIf((_object, value) => value !== null && value !== '')
  @Matches(/^[\w.\-]{2,64}@[A-Za-z]{2,32}$/, {
    message: 'That does not look like a UPI ID.',
  })
  upiId?: string | null;
}
