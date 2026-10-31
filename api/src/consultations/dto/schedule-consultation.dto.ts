import {
  IsBoolean,
  IsIn,
  IsISO8601,
  IsMongoId,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

import {
  CONSULTATION_MODES,
  type ConsultationMode,
} from '@/database/schemas/consultation.schema';

/// `POST /consultations/schedule` — the patient booking a slot.
///
/// The counterpart to `RequestConsultationDto`, and deliberately a separate
/// shape: an instant request may name no doctor and never carries a time, while
/// a booking is meaningless without both. Folding them into one DTO would make
/// `doctorId` and `scheduledAt` optional on the route that cannot work without
/// them, which is how a booking with nobody and no time gets written.
export class ScheduleConsultationDto {
  /// Required here, unlike on an instant request. A booking is an appointment
  /// with a person; "book me with anyone at 3pm on Thursday" is not something
  /// any doctor has agreed to.
  @IsMongoId({ message: 'That doctor is no longer available.' })
  doctorId!: string;

  @IsIn(CONSULTATION_MODES, {
    message: 'Choose a video or an audio consultation.',
  })
  mode!: ConsultationMode;

  /// When the appointment is for, as an ISO instant.
  ///
  /// An instant rather than a wall-clock string, because the app sends the slot
  /// the patient tapped and both phones and the server have to agree on which
  /// moment that was. The service refuses one in the past — a slot that has
  /// already gone is a slot the strip should not have offered.
  @IsISO8601(
    { strict: true },
    { message: 'Pick a time for the appointment.' },
  )
  scheduledAt!: string;

  /// What the patient wants to discuss, in their own words. Optional, and the
  /// doctor sees it on the appointment card before the call.
  @IsOptional()
  @IsString()
  // A safety cap, not a writing limit: the app shows no counter.
  @MaxLength(5000)
  concern?: string;

  @IsOptional()
  @IsBoolean()
  isAnonymous?: boolean;

  /// Same as on the instant request: consent to recording, ignored when the
  /// booking is anonymous.
  @IsOptional()
  @IsBoolean()
  recordingConsent?: boolean;

  /// The alias to show the doctor. Ignored unless `isAnonymous` is true, for
  /// the same reason it is on the instant request: a name alongside a named
  /// consultation is the patient's real one, and that comes off their record.
  @IsOptional()
  @IsString()
  @MaxLength(60)
  alias?: string;
}
