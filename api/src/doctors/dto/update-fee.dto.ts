import { IsInt, Max, Min, ValidateIf } from 'class-validator';

/// `PATCH /doctors/me/fee` — what a consultation costs.

/// The platform's ceiling, and its floor.
///
/// The floor is **1**, not 0. A zero-rupee consultation would go through a
/// payment flow that has no zero case, and "free" is a platform decision with
/// billing consequences rather than something a doctor sets in a text field.
/// The app's `ManagePracticeSetup` refuses the same value, so the two agree.
const MIN_FEE = 1;
const MAX_FEE = 100000;

/// Both optional, and at least one required.
///
/// It used to be `videoFee` required and `audioFee` optional, because the
/// practice-setup screen collected **one** amount and wrote it to both. It now
/// collects them separately — a voice call is cheaper to give and cheaper to
/// take, and doctors price it that way — so either field has to be settable on
/// its own. A field left out means "leave it alone", which is what lets one row
/// of a settings screen save without restating the other.
///
/// `ValidateIf` rather than `@IsOptional()`, and that is not a style choice.
/// `@IsOptional()` skips every other rule for **null as well as undefined**, so
/// `{ videoFee: null }` passed validation untouched and stored a null price —
/// a 200 answer and an unpriced consultation. Absent means "leave it alone";
/// null is an attempt to remove a price, and it is refused.
export class UpdateFeeDto {
  @ValidateIf((_object, value) => value !== undefined)
  @IsInt({ message: 'Enter your video consultation fee as a whole number.' })
  @Min(MIN_FEE, { message: 'A consultation fee has to be at least ₹1.' })
  @Max(MAX_FEE, {
    message: 'That fee is higher than the platform allows.',
  })
  videoFee?: number;

  @ValidateIf((_object, value) => value !== undefined)
  @IsInt({ message: 'Enter your audio consultation fee as a whole number.' })
  @Min(MIN_FEE, { message: 'A consultation fee has to be at least ₹1.' })
  @Max(MAX_FEE, {
    message: 'That fee is higher than the platform allows.',
  })
  audioFee?: number;
}
