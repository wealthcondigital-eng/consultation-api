import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, mongo, Types } from 'mongoose';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import {
  isMediaSeal,
  mediaCipher,
  newMediaSeal,
} from '@/common/crypto/data-cipher';

/// The bytes behind call recordings: the GridFS bucket `recordings`.
///
/// Its own bucket rather than a folder in `doctor_documents`, so a recording —
/// tens to hundreds of megabytes of a patient's consultation — can never be
/// read through a route that checks ownership of a certificate or an avatar,
/// and so the two can be sized, backed up or moved to S3 separately.
///
/// Two kinds of file live here, both named after the recording's id:
///
///  * `<id>.part<n>` — one uploaded chunk. A GridFS file per part rather than
///    a row of Binary data, because joining them is then a stream from one
///    file into the next with no part ever held whole, and because every byte
///    of a recording sits in one bucket, so erasing it is one name query.
///  * `<id>` — the joined recording, written by `join` and what is streamed.
@Injectable()
export class RecordingStorageService {
  private readonly logger = new Logger(RecordingStorageService.name);

  constructor(@InjectConnection() private readonly connection: Connection) {}

  private bucket(): mongo.GridFSBucket {
    const db = this.connection.db;

    if (!db) {
      // Only reachable before the connection opens, as in DocumentStorageService.
      throw new Error('The database connection is not open yet.');
    }

    return new mongo.GridFSBucket(db, { bucketName: 'recordings' });
  }

  private static partName(recordingId: string, index: number): string {
    return `${recordingId}.part${index}`;
  }

  /// Stores one part, replacing any earlier upload of the same index.
  ///
  /// The new file is written before the old one is removed, so a crash in
  /// between leaves two copies of a part — `partsOf` reads the newest — rather
  /// than none.
  async storePart(recordingId: string, index: number, bytes: Buffer): Promise<void> {
    const name = RecordingStorageService.partName(recordingId, index);
    // Every byte of a recording is encrypted before it is stored, parts
    // included; see `data-cipher.ts`.
    const seal = newMediaSeal();
    const upload = this.bucket().openUploadStream(name, {
      metadata: { recordingId, index, ...(seal ? { seal } : {}) },
    });

    if (seal) {
      await pipeline(Readable.from([bytes]), mediaCipher(seal), upload);
    } else {
      await pipeline(Readable.from([bytes]), upload);
    }

    const stale = await this.bucket()
      .find({ filename: name, _id: { $ne: upload.id } })
      .toArray();
    await this.deleteFiles(stale);
  }

  /// The newest stored file for every part index, keyed by index.
  async partsOf(recordingId: string): Promise<Map<number, mongo.GridFSFile>> {
    const files = await this.bucket()
      .find({ filename: { $regex: `^${recordingId}\\.part\\d+$` } })
      .sort({ uploadDate: 1 })
      .toArray();

    const parts = new Map<number, mongo.GridFSFile>();
    for (const file of files) {
      // Ascending upload date, so a later revision overwrites an earlier one.
      parts.set(Number(/\.part(\d+)$/.exec(file.filename)?.[1]), file);
    }
    return parts;
  }

  /// Streams [parts], in order, into one new file and answers its id and
  /// length. Never holds more than one GridFS chunk of any part in memory.
  async join(
    recordingId: string,
    parts: readonly mongo.GridFSFile[],
    mimeType: string,
  ): Promise<{ id: string; length: number }> {
    const bucket = this.bucket();
    const seal = newMediaSeal();
    const upload = bucket.openUploadStream(recordingId, {
      contentType: mimeType,
      metadata: { recordingId, mimeType, ...(seal ? { seal } : {}) },
    });

    // Each part is decrypted under its own seal and the whole re-encrypted
    // under the joined file's, so a range request needs only one.
    const source = async function* () {
      for (const part of parts) {
        const raw = bucket.openDownloadStream(part._id);
        const partSeal: unknown = part.metadata?.seal;
        yield* isMediaSeal(partSeal) ? raw.pipe(mediaCipher(partSeal)) : raw;
      }
    };

    if (seal) {
      await pipeline(source, mediaCipher(seal), upload);
    } else {
      await pipeline(source, upload);
    }

    const [file] = await bucket.find({ _id: upload.id }).toArray();
    return { id: String(upload.id), length: file?.length ?? 0 };
  }

  /// Opens the joined file, or bytes [start, end] of it — both inclusive, as
  /// an HTTP range is. Null when the file has gone.
  async open(
    storageKey: string,
    range?: { start: number; end: number },
  ): Promise<{ stream: NodeJS.ReadableStream; length: number } | null> {
    if (!Types.ObjectId.isValid(storageKey)) return null;
    const id = new Types.ObjectId(storageKey);

    const [file] = await this.bucket().find({ _id: id }).toArray();
    if (!file) return null;

    // GridFS's `end` is exclusive.
    const raw = this.bucket().openDownloadStream(
      id,
      range ? { start: range.start, end: range.end + 1 } : undefined,
    );

    // CTR decrypts from any offset, which is what lets the player seek.
    const seal: unknown = file.metadata?.seal;
    if (!isMediaSeal(seal)) return { stream: raw, length: file.length };

    const decipher = mediaCipher(seal, range?.start ?? 0);
    raw.on('error', (error: Error) => decipher.destroy(error));
    return { stream: raw.pipe(decipher), length: file.length };
  }

  /// Removes every part of a recording, leaving the joined file.
  async removeParts(recordingId: string): Promise<void> {
    const files = await this.bucket()
      .find({ filename: { $regex: `^${recordingId}\\.part\\d+$` } })
      .toArray();
    await this.deleteFiles(files);
  }

  /// Removes everything stored for a recording: parts and joined file(s).
  async removeAll(recordingId: string): Promise<void> {
    const files = await this.bucket()
      .find({ filename: { $regex: `^${recordingId}(\\.part\\d+)?$` } })
      .toArray();
    await this.deleteFiles(files);
  }

  /// Removes one joined file by id — the loser of two concurrent `complete`s.
  async removeFile(storageKey: string): Promise<void> {
    if (!Types.ObjectId.isValid(storageKey)) return;
    const files = await this.bucket()
      .find({ _id: new Types.ObjectId(storageKey) })
      .toArray();
    await this.deleteFiles(files);
  }

  private async deleteFiles(files: readonly mongo.GridFSFile[]): Promise<void> {
    for (const file of files) {
      // Per file, failures swallowed: a file already gone is the outcome asked for.
      try {
        await this.bucket().delete(file._id);
      } catch (error) {
        this.logger.warn(`could not delete ${file.filename}: ${String(error)}`);
      }
    }
  }
}
