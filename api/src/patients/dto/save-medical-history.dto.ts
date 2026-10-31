import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';

/// `PUT /patients/me/medical-history`, as the medical-history form sends it.
///
/// A replacement rather than a merge, which is why every list is required and
/// none is optional: the screen owns the whole record, and an entry the patient
/// deleted has to actually disappear. A PATCH here would quietly put it back —
/// the same reason `PUT /doctors/me/availability` is a PUT.
///
/// The caps are the form's own limits restated where they can be enforced. They
/// are generous on purpose: a patient on eleven medications is a patient who
/// most needs the doctor to see the list.
export class SaveMedicalHistoryDto {
  @IsArray()
  @ArrayMaxSize(40, { message: 'That is more conditions than we can store.' })
  @IsString({ each: true })
  @MaxLength(120, { each: true })
  conditions!: string[];

  @IsArray()
  @ArrayMaxSize(40, { message: 'That is more medications than we can store.' })
  @IsString({ each: true })
  @MaxLength(120, { each: true })
  medications!: string[];

  @IsArray()
  @ArrayMaxSize(40, { message: 'That is more allergies than we can store.' })
  @IsString({ each: true })
  @MaxLength(120, { each: true })
  allergies!: string[];

  @IsArray()
  @ArrayMaxSize(40, {
    message: 'That is more procedures than we can store.',
  })
  @IsString({ each: true })
  @MaxLength(120, { each: true })
  surgeries!: string[];

  /// Null clears it. `ValidateIf` is what lets null through while still holding
  /// a real value to the length limit.
  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @IsString()
  @MaxLength(2000, {
    message: 'Please keep your notes under 2000 characters.',
  })
  notes?: string | null;
}
