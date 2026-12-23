import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';

import { decryptText } from '@/common/crypto/data-cipher';
import type { CurrentAppUser } from '@/common/auth/app-jwt.guard';
import {
  doctorPhotoUrl,
  withTitle,
} from '@/consultations/consultations.service';
import {
  CallRecording,
  type CallRecordingDoc,
  type TranscriptSegment,
  type TranscriptStatus,
} from '@/database/schemas/call-recording.schema';
import {
  Consultation,
  type ConsultationDoc,
  type ConsultationMode,
} from '@/database/schemas/consultation.schema';
import { Doctor, type DoctorDoc } from '@/database/schemas/doctor.schema';

import type { CreateRecordingDto } from './dto/create-recording.dto';
import { RecordingStorageService } from './recording-storage.service';
import { TranscriptWorker } from './transcript-worker';

/// One recording as either app lists it.
export interface RecordingJson {
  id: string;
  consultationId: string;
  mode: ConsultationMode;
  durationSeconds: number;
  sizeBytes: number;
  mimeType: string;
  status: 'uploading' | 'ready';
  /// When the call happened, not when the upload finished.
  recordedAt: string;
  streamUrl: string;
  doctor: { userId: string | null; name: string; photoUrl: string | null };
  patient: { userId: string; name: string };
  /// Text and segments are empty until `status` is `ready`; a ready transcript
  /// with empty text is a call Whisper heard no speech in.
  transcript: {
    status: TranscriptStatus;
    text: string;
    language: string | null;
    segments: TranscriptSegment[];
  };
}

/// What `POST /recordings` answers: the row, the part size to cut the file
/// into, and which parts are already stored so a retry resumes.
export interface RecordingUploadJson {
  recording: RecordingJson;
  chunkSize: number;
  receivedChunks: number[];
}

/// Recordings of consultation calls: made and uploaded by the patient's phone,
/// listed and played by both the patient and the doctor of that consultation.
///
/// Who may see a recording is decided by the two user ids on its row and
/// nothing else. A caller who is neither gets 404 rather than 403 — a
/// recording's existence is itself something about somebody else's health.
@Injectable()
export class RecordingsService {
  private readonly logger = new Logger(RecordingsService.name);

  /// The part size. 4 MiB keeps one request well under nginx's 12 MB body
  /// limit and one part well under Mongo's 16 MB document limit, while a
  /// 100 MB call is still only 25 requests.
  static readonly chunkSize = 4 * 1024 * 1024;

  /// The ceiling on one recording. A compressed half-hour video call is far
  /// below this; anything above it is a phone that skipped compression.
  static readonly maxBytes = 300 * 1024 * 1024;

  constructor(
    @InjectModel(CallRecording.name)
    private readonly recordings: Model<CallRecordingDoc>,
    @InjectModel(Consultation.name)
    private readonly consultations: Model<ConsultationDoc>,
    @InjectModel(Doctor.name) private readonly doctors: Model<DoctorDoc>,
    private readonly storage: RecordingStorageService,
    private readonly transcripts: TranscriptWorker,
  ) {}

  /// Starts an upload, or finds the one this phone already started.
  async create(
    user: CurrentAppUser,
    dto: CreateRecordingDto,
  ): Promise<RecordingUploadJson> {
    const consultation = Types.ObjectId.isValid(dto.consultationId)
      ? await this.consultations.findById(dto.consultationId).exec()
      : null;

    // Only the patient's phone records. Somebody else's consultation reads as
    // missing, for the same reason the stream route answers 404.
    if (!consultation || !consultation.patientUserId.equals(user.objectId)) {
      throw new NotFoundException({
        code: 'consultation_missing',
        message: 'That consultation no longer exists.',
      });
    }

    if (consultation.isAnonymous || consultation.recordingConsent !== true) {
      throw new ForbiddenException({
        code: 'recording_not_allowed',
        message: 'This consultation was not set up to be recorded.',
      });
    }

    if (dto.sizeBytes > RecordingsService.maxBytes) {
      throw new PayloadTooLargeException({
        code: 'recording_too_large',
        message: 'This recording is larger than 300 MB and cannot be saved.',
      });
    }

    const mimeType = dto.mimeType.split(';')[0].trim().toLowerCase();
    if (!/^(video|audio)\/[\w.+-]+$/.test(mimeType)) {
      throw new BadRequestException({
        code: 'recording_type_unsupported',
        message: 'Only audio or video recordings can be saved.',
      });
    }

    const chunkCount = Math.ceil(dto.sizeBytes / RecordingsService.chunkSize);
    const existing = await this.recordings
      .findOne({ consultationId: consultation._id, recordedByUserId: user.objectId })
      .exec();

    if (existing?.status === 'ready') {
      return this.uploadJson(existing, consultation);
    }

    if (existing) {
      // A retry. A different size means a different file — the phone
      // re-compressed — so the parts stored so far belong to the old one.
      if (existing.sizeBytes !== dto.sizeBytes) {
        await this.storage.removeParts(String(existing._id));
        existing.receivedChunks = [];
      }
      existing.sizeBytes = dto.sizeBytes;
      existing.chunkCount = chunkCount;
      existing.durationSeconds = dto.durationSeconds;
      existing.mimeType = mimeType;
      existing.mode = dto.mode;
      await existing.save();
      return this.uploadJson(existing, consultation);
    }

    let created: CallRecordingDoc;
    try {
      created = await this.recordings.create({
        consultationId: consultation._id,
        patientUserId: consultation.patientUserId,
        doctorUserId: consultation.doctorUserId,
        doctorId: consultation.doctorId,
        recordedByUserId: user.objectId,
        mode: dto.mode,
        durationSeconds: dto.durationSeconds,
        sizeBytes: dto.sizeBytes,
        mimeType,
        status: 'uploading',
        receivedChunks: [],
        chunkCount,
      });
    } catch (error) {
      // Two first attempts racing: the unique index let one through, and the
      // other resumes it rather than failing.
      if ((error as { code?: number }).code === 11000) {
        return this.create(user, dto);
      }
      throw error;
    }

    this.logger.log(
      `recording ${created.id} started for consultation ${consultation.id} ` +
        `(${dto.sizeBytes} bytes, ${chunkCount} part(s))`,
    );

    return this.uploadJson(created, consultation);
  }

  /// Stores part [index]. Re-sending a part replaces it.
  async putChunk(
    user: CurrentAppUser,
    recordingId: string,
    index: number,
    body: unknown,
  ): Promise<{ received: number; receivedChunks: number[] }> {
    const recording = await this.ownUpload(user, recordingId);

    if (!Number.isInteger(index) || index < 0 || index >= recording.chunkCount) {
      throw new BadRequestException({
        code: 'chunk_index_invalid',
        message: 'That part of the recording does not exist.',
      });
    }

    if (recording.status === 'ready') {
      return { received: index, receivedChunks: allIndexes(recording.chunkCount) };
    }

    const bytes = Buffer.isBuffer(body) ? body : null;

    // Every part is exactly `chunkSize` except the last, which is the rest.
    // Checked here so a phone cutting the file wrongly hears about it on the
    // first part, not after uploading all of them.
    const expected =
      index < recording.chunkCount - 1
        ? RecordingsService.chunkSize
        : recording.sizeBytes - RecordingsService.chunkSize * (recording.chunkCount - 1);

    if (!bytes || bytes.byteLength !== expected) {
      throw new BadRequestException({
        code: 'chunk_size_invalid',
        message: `Part ${index} should be ${expected} bytes, not ${bytes?.byteLength ?? 0}.`,
      });
    }

    await this.storage.storePart(String(recording._id), index, bytes);

    const updated = await this.recordings
      .findByIdAndUpdate(
        recording._id,
        { $addToSet: { receivedChunks: index } },
        { new: true },
      )
      .exec();

    return {
      received: index,
      receivedChunks: sorted(updated?.receivedChunks ?? [index]),
    };
  }

  /// Joins the parts into the recording. Answers the finished row.
  async complete(
    user: CurrentAppUser,
    recordingId: string,
  ): Promise<{ recording: RecordingJson }> {
    const recording = await this.ownUpload(user, recordingId);
    const id = String(recording._id);

    if (recording.status === 'ready') {
      return { recording: await this.toJson(recording) };
    }

    // Read off the bucket rather than off `receivedChunks`: the row says what
    // was acknowledged, the bucket says what is actually there.
    const parts = await this.storage.partsOf(id);
    const missing = allIndexes(recording.chunkCount).filter((i) => !parts.has(i));

    if (missing.length) {
      throw new ConflictException({
        code: 'chunks_missing',
        message: 'Some of the recording has not been uploaded yet.',
        missing,
      });
    }

    const ordered = allIndexes(recording.chunkCount).map((i) => parts.get(i)!);
    const partBytes = ordered.reduce((total, part) => total + part.length, 0);

    if (partBytes !== recording.sizeBytes) {
      throw new ConflictException({
        code: 'size_mismatch',
        message: 'The uploaded recording is not the size the phone said it was.',
      });
    }

    const joined = await this.storage.join(id, ordered, recording.mimeType);

    if (joined.length !== recording.sizeBytes) {
      await this.storage.removeFile(joined.id);
      throw new ConflictException({
        code: 'size_mismatch',
        message: 'The uploaded recording is not the size the phone said it was.',
      });
    }

    // Conditional on still uploading, so of two `complete`s racing exactly
    // one file is kept; the loser removes its own copy and reads the winner's.
    const ready = await this.recordings
      .findOneAndUpdate(
        { _id: recording._id, status: 'uploading' },
        {
          $set: {
            status: 'ready',
            storageKey: joined.id,
            receivedChunks: allIndexes(recording.chunkCount),
          },
        },
        { new: true },
      )
      .exec();

    if (!ready) {
      await this.storage.removeFile(joined.id);
      const current = await this.ownUpload(user, recordingId);
      return { recording: await this.toJson(current) };
    }

    await this.storage.removeParts(id);

    this.logger.log(`recording ${id} ready (${joined.length} bytes)`);

    // Not awaited: transcription takes minutes, and the phone only needs to
    // hear the upload is safe.
    this.transcripts.kick();

    return { recording: await this.toJson(ready) };
  }

  /// Ready recordings the caller is a party to, newest call first. [withUserId]
  /// narrows to the ones made with one other person — a patient↔doctor thread.
  async list(user: CurrentAppUser, withUserId?: string): Promise<RecordingJson[]> {
    const me = user.objectId;
    let parties: Record<string, unknown>[];

    if (withUserId) {
      // A malformed id names nobody, so it matches nothing.
      if (!Types.ObjectId.isValid(withUserId)) return [];
      const other = new Types.ObjectId(withUserId);
      parties = [
        { patientUserId: me, doctorUserId: other },
        { doctorUserId: me, patientUserId: other },
        // The patient's appointment history names its doctor by the doctor
        // record's id, not the doctor's user id, so its "Chat" link sends
        // that. Same thread either way.
        { patientUserId: me, doctorId: other },
      ];
    } else {
      parties = [{ patientUserId: me }, { doctorUserId: me }];
    }

    const rows = await this.recordings
      .find({ status: 'ready', $or: parties })
      .sort({ createdAt: -1 })
      .limit(200)
      .exec();

    const consultations = await this.consultations
      .find({ _id: { $in: rows.map((row) => row.consultationId) } })
      .exec();
    const doctors = await this.doctors
      .find({ _id: { $in: rows.map((row) => row.doctorId).filter(Boolean) } })
      .exec();

    const byConsultation = new Map(consultations.map((c) => [String(c._id), c]));
    const byDoctor = new Map(doctors.map((d) => [String(d._id), d]));

    return rows
      .map((row) =>
        this.shape(
          row,
          byConsultation.get(String(row.consultationId)) ?? null,
          row.doctorId ? (byDoctor.get(String(row.doctorId)) ?? null) : null,
        ),
      )
      .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
  }

  /// A ready recording the caller may play, or 404.
  async playable(user: CurrentAppUser, recordingId: string): Promise<CallRecordingDoc> {
    const recording = Types.ObjectId.isValid(recordingId)
      ? await this.recordings.findById(recordingId).exec()
      : null;

    const isParty =
      recording != null &&
      (recording.patientUserId.equals(user.objectId) ||
        recording.doctorUserId?.equals(user.objectId) === true);

    if (!recording || !isParty || recording.status !== 'ready' || !recording.storageKey) {
      throw missing();
    }

    return recording;
  }

  /// Opens a recording's bytes, whole or a range. Null when the file has gone.
  open(recording: CallRecordingDoc, range?: { start: number; end: number }) {
    return this.storage.open(recording.storageKey as string, range);
  }

  /// Erases every recording of [patientUserId]'s consultations — rows, joined
  /// files and any parts of an unfinished upload. Called by account deletion.
  async removeForPatient(patientUserId: Types.ObjectId): Promise<number> {
    const rows = await this.recordings
      .find({ patientUserId })
      .select('_id')
      .exec();

    for (const row of rows) {
      await this.storage.removeAll(String(row._id));
    }
    await this.recordings.deleteMany({ patientUserId }).exec();

    return rows.length;
  }

  /// The caller's own upload, or 404. Only the phone that recorded may add to
  /// or finish it.
  private async ownUpload(
    user: CurrentAppUser,
    recordingId: string,
  ): Promise<CallRecordingDoc> {
    const recording = Types.ObjectId.isValid(recordingId)
      ? await this.recordings.findById(recordingId).exec()
      : null;

    if (!recording || !recording.recordedByUserId.equals(user.objectId)) {
      throw missing();
    }
    return recording;
  }

  private async uploadJson(
    recording: CallRecordingDoc,
    consultation: ConsultationDoc,
  ): Promise<RecordingUploadJson> {
    const doctor = recording.doctorId
      ? await this.doctors.findById(recording.doctorId).exec()
      : null;

    return {
      recording: this.shape(recording, consultation, doctor),
      chunkSize: RecordingsService.chunkSize,
      receivedChunks:
        recording.status === 'ready'
          ? allIndexes(recording.chunkCount)
          : sorted(recording.receivedChunks),
    };
  }

  private async toJson(recording: CallRecordingDoc): Promise<RecordingJson> {
    const [consultation, doctor] = await Promise.all([
      this.consultations.findById(recording.consultationId).exec(),
      recording.doctorId ? this.doctors.findById(recording.doctorId).exec() : null,
    ]);
    return this.shape(recording, consultation, doctor);
  }

  private shape(
    recording: CallRecordingDoc,
    consultation: ConsultationDoc | null,
    doctor: DoctorDoc | null,
  ): RecordingJson {
    const id = String(recording._id);
    const recordedAt =
      consultation?.startedAt ??
      consultation?.acceptedAt ??
      consultation?.requestedAt ??
      recording.createdAt;

    return {
      id,
      consultationId: String(recording.consultationId),
      mode: recording.mode,
      durationSeconds: recording.durationSeconds,
      sizeBytes: recording.sizeBytes,
      mimeType: recording.mimeType,
      status: recording.status,
      recordedAt: recordedAt.toISOString(),
      streamUrl: `/recordings/${id}/stream`,
      doctor: {
        userId: recording.doctorUserId ? String(recording.doctorUserId) : null,
        name: withTitle(doctor?.fullName ?? ''),
        photoUrl: doctor ? doctorPhotoUrl(doctor) : null,
      },
      // The name the doctor saw on the call. Never an alias: an anonymous
      // consultation cannot have a recording.
      patient: {
        userId: String(recording.patientUserId),
        name: consultation?.patientName || 'Patient',
      },
      transcript: transcriptJson(recording),
    };
  }
}

function missing(): NotFoundException {
  return new NotFoundException({
    code: 'recording_missing',
    message: 'That recording no longer exists.',
  });
}

function transcriptJson(recording: CallRecordingDoc): RecordingJson['transcript'] {
  const status = recording.transcriptStatus ?? 'pending';
  const ready = status === 'ready';

  return {
    status,
    text: ready ? decryptText(recording.transcriptText ?? '') : '',
    language: recording.transcriptLanguage ?? null,
    segments: ready
      ? (recording.transcriptSegments ?? []).map(({ start, end, text }) => ({
          start,
          end,
          text: decryptText(text),
        }))
      : [],
  };
}

function allIndexes(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index);
}

function sorted(indexes: readonly number[]): number[] {
  return [...indexes].sort((a, b) => a - b);
}
