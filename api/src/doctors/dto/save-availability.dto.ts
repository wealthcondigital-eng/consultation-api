import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

import { WEEKDAYS, type Weekday } from '@/database/schemas/doctor.schema';

/// Mirrors what `ApiDoctorOnboardingRemoteDataSource.saveAvailability` sends.
///
/// The rules repeat `DoctorAvailability.validationError` in the app on purpose:
/// the screen checks them so the doctor sees the problem before they tap Save,
/// and the API checks them because a client-side check is a courtesy rather
/// than a constraint. What the API cannot delegate at all — that windows do not
/// overlap and that each one runs forwards — is checked in the service, where
/// the whole set is in hand.

export class AvailabilityWindowDto {
  @IsInt()
  @Min(0)
  @Max(1439)
  startMinute!: number;

  @IsInt()
  @Min(1)
  @Max(1440)
  endMinute!: number;
}

export class SaveAvailabilityDto {
  /// Optional so a caller that only means to change the schedule does not have
  /// to restate whether the doctor is online. Absent leaves the stored value.
  @IsOptional()
  @IsBoolean()
  isOnline?: boolean;

  @IsArray({ message: 'Pick the days you consult on.' })
  @ArrayMaxSize(7)
  @IsIn(WEEKDAYS, {
    each: true,
    message: 'That is not a day of the week.',
  })
  days!: Weekday[];

  /// 48 is a half-hour grid across a full day — far more than a real schedule
  /// and still a bound, so a malformed client cannot write an unbounded array
  /// into the document.
  @IsArray({ message: 'Pick the times you consult in.' })
  @ArrayMaxSize(48)
  @ValidateNested({ each: true })
  @Type(() => AvailabilityWindowDto)
  slots!: AvailabilityWindowDto[];
}
