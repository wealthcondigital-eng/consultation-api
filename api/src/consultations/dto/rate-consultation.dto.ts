import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/// `POST /consultations/:id/rate` — what the feedback screen sends.
export class RateConsultationDto {
  @IsInt({ message: 'Give the consultation a rating from 1 to 5.' })
  @Min(1, { message: 'Give the consultation a rating from 1 to 5.' })
  @Max(5, { message: 'Give the consultation a rating from 1 to 5.' })
  rating!: number;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  feedback?: string;

  /// How the connection was, 1-5. Optional, and deliberately not part of the
  /// doctor's average — see `Consultation.callQuality`.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  callQuality?: number;

  /// The experience chips the patient tapped.
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(10)
  @MaxLength(40, { each: true })
  tags?: string[];
}
