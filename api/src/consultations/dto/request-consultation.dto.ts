import {
  IsBoolean,
  IsIn,
  IsMongoId,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

import {
  CONSULTATION_MODES,
  type ConsultationMode,
} from '@/database/schemas/consultation.schema';

/// `POST /consultations/instant` — the patient asking for a doctor now.
export class RequestConsultationDto {
  @IsIn(CONSULTATION_MODES, {
    message: 'Choose a video or an audio consultation.',
  })
  mode!: ConsultationMode;

  /// Set when the patient came in through a speciality tile. Absent means
  /// "anyone", which is what the Consult Now card sends.
  @IsOptional()
  @IsString()
  @MaxLength(120)
  speciality?: string;

  /// The doctor the patient picked off a listing.
  ///
  /// Binding rather than a preference: someone who tapped a named doctor's card
  /// is asking for *that* doctor, and quietly ringing a different one is not a
  /// smaller version of what they asked for. If they cannot take it, the request
  /// times out and the patient is told, rather than being put through to a
  /// stranger they did not choose.
  @IsOptional()
  @IsMongoId({ message: 'That doctor is no longer available.' })
  doctorId?: string;

  /// The patient's choice, not a setting: an anonymous consultation shows the
  /// doctor an alias and nothing else.
  @IsOptional()
  @IsBoolean()
  isAnonymous?: boolean;

  /// The patient agreed to the call being recorded on their phone. Ignored on
  /// an anonymous request — those are never recorded.
  @IsOptional()
  @IsBoolean()
  recordingConsent?: boolean;

  /// The alias to show the doctor on an anonymous request. Ignored unless
  /// `isAnonymous` is true — a name sent alongside a non-anonymous request is
  /// the patient's real one, and that comes off their record rather than off
  /// the wire.
  @IsOptional()
  @IsString()
  @MaxLength(60)
  alias?: string;

  /// What the patient wants to discuss, in their own words.
  ///
  /// Sent on the request rather than typed into the call once it connects,
  /// because the doctor reads it while deciding whether to answer — on an
  /// anonymous consultation it is the only thing they know about the person
  /// ringing them.
  @IsOptional()
  @IsString()
  // A safety cap, not a writing limit: the app shows no counter.
  @MaxLength(5000)
  concern?: string;
}
