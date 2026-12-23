import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

import {
  CONSULTATION_MODES,
  type ConsultationMode,
} from './consultation.schema';

/// `uploading` until every chunk is in and the parts have been joined into one
/// file; `ready` from then on. Only `ready` rows are ever listed or streamed.
export type CallRecordingStatus = 'uploading' | 'ready';

/// Where a ready recording's transcript is. `pending` until `TranscriptWorker`
/// claims it; `unavailable` when the server has no OpenAI key; `failed` is
/// retried until `transcriptAttempts` reaches three.
export const TRANSCRIPT_STATUSES = [
  'pending',
  'processing',
  'ready',
  'failed',
  'unavailable',
] as const;
export type TranscriptStatus = (typeof TRANSCRIPT_STATUSES)[number];

/// One stretch of speech, in seconds from the start of the recording.
export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

/// One recording of a consultation call, made on the patient's phone with
/// their consent and uploaded in chunks.
///
/// The bytes are not here. They live in the GridFS bucket `recordings` — the
/// parts while uploading, one file once complete — and `storageKey` points at
/// the final file. This row is what both parties list and what decides who may
/// stream it.
///
/// Both user ids are copied off the consultation rather than joined at read
/// time: the list and the stream check are "is the caller one of these two",
/// and that should be one indexed read, not a lookup per row.
@Schema({ collection: 'call_recordings', timestamps: true })
export class CallRecording {
  @Prop({ type: Types.ObjectId, ref: 'Consultation', required: true, index: true })
  consultationId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  patientUserId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', default: null, index: true })
  doctorUserId!: Types.ObjectId | null;

  @Prop({ type: Types.ObjectId, ref: 'Doctor', default: null })
  doctorId!: Types.ObjectId | null;

  /// Whose phone made it. Always the patient today; a field of its own so the
  /// unique key below still means "one per recorder" if that ever changes.
  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  recordedByUserId!: Types.ObjectId;

  @Prop({ type: String, required: true, enum: CONSULTATION_MODES })
  mode!: ConsultationMode;

  @Prop({ type: Number, required: true, min: 0 })
  durationSeconds!: number;

  /// The size the phone declared for the compressed file. `complete` refuses to
  /// mark the recording ready unless the joined parts add up to exactly this.
  @Prop({ type: Number, required: true, min: 1 })
  sizeBytes!: number;

  @Prop({ type: String, required: true })
  mimeType!: string;

  @Prop({ type: String, enum: ['uploading', 'ready'], default: 'uploading' })
  status!: CallRecordingStatus;

  /// The GridFS id of the joined file, as a string. Null while uploading.
  @Prop({ type: String, default: null })
  storageKey!: string | null;

  /// Indexes of the parts stored so far, so an interrupted upload resumes
  /// rather than starting over on a patient's mobile data.
  @Prop({ type: [Number], default: [] })
  receivedChunks!: number[];

  @Prop({ type: Number, required: true, min: 1 })
  chunkCount!: number;

  /// Rows written before transcripts existed have no value here; Mongoose
  /// fills in `pending` on read, and the worker's claim matches a missing
  /// field too, so they are transcribed like new ones.
  @Prop({ type: String, enum: TRANSCRIPT_STATUSES, default: 'pending' })
  transcriptStatus!: TranscriptStatus;

  @Prop({ type: String, default: null })
  transcriptText!: string | null;

  @Prop({
    type: [{ _id: false, start: Number, end: Number, text: String }],
    default: [],
  })
  transcriptSegments!: TranscriptSegment[];

  /// The language Whisper heard spoken — Hindi, English, Telugu… The
  /// transcript itself is always English: see `transcriptInEnglish`.
  @Prop({ type: String, default: null })
  transcriptLanguage!: string | null;

  /// True once the transcript was made in English (Whisper's translate
  /// task), whatever was spoken. Transcripts from before that was the rule
  /// are false here, and `TranscriptWorker` redoes them once.
  @Prop({ type: Boolean, default: false })
  transcriptInEnglish!: boolean;

  @Prop({ type: Number, default: 0 })
  transcriptAttempts!: number;

  @Prop({ type: String, default: null })
  transcriptError!: string | null;

  @Prop({ type: Date, default: null })
  transcribedAt!: Date | null;

  createdAt!: Date;
  updatedAt!: Date;
}

export type CallRecordingDoc = HydratedDocument<CallRecording>;

export const CallRecordingSchema = SchemaFactory.createForClass(CallRecording);

// One recording per consultation per recorder: a retried `POST /recordings`
// finds the row it made last time instead of starting a second upload.
CallRecordingSchema.index(
  { consultationId: 1, recordedByUserId: 1 },
  { unique: true },
);
