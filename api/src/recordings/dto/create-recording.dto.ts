import {
  IsIn,
  IsInt,
  IsMongoId,
  IsNumber,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';

import {
  CONSULTATION_MODES,
  type ConsultationMode,
} from '@/database/schemas/consultation.schema';

/// `POST /recordings` — the patient's phone announcing a recording it is about
/// to upload. The size ceiling and the type check are in the service, so each
/// fails with its own `code` rather than a generic validation message.
export class CreateRecordingDto {
  @IsMongoId({ message: 'That consultation no longer exists.' })
  consultationId!: string;

  @IsIn(CONSULTATION_MODES, { message: 'A recording is video or audio.' })
  mode!: ConsultationMode;

  @IsNumber({}, { message: 'The recording has no length.' })
  @Min(0, { message: 'The recording has no length.' })
  durationSeconds!: number;

  @IsInt({ message: 'The recording is empty.' })
  @Min(1, { message: 'The recording is empty.' })
  sizeBytes!: number;

  @IsString()
  @MaxLength(100)
  mimeType!: string;
}
