import { Injectable, Logger, PayloadTooLargeException, BadRequestException } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, mongo } from 'mongoose';
import { Readable } from 'node:stream';

import { isFileSeal, openSealStream, sealFile, type FileSeal } from '@/common/crypto/data-cipher';

/// The store behind a doctor's uploaded documents.
///
/// GridFS rather than a bucket, and that is a deliberate stop-gap: `DOCUMENTS_BUCKET`
/// is still unset — spreadsheet row 15, waiting on the CTO — and until it exists a
/// doctor who attaches a certificate has nowhere to put it, which means their
/// application reaches the console with no documents and can never be approved.
/// Mongo is already here, already backed up and already the only credential this
/// service holds, so it is where the files go until S3 is provisioned.
///
/// The trade is written down rather than hidden: GridFS keeps the bytes in the
/// same cluster as the records, so a database dump now contains registration
/// paperwork. That is acceptable for the tens of files a review queue sees and
/// is the reason `DocumentUrlService` still prefers a real bucket the moment one
/// is configured.
///
/// Files are addressed by the same `storageKey` an object store would use —
/// `doctors/<userId>/<fileName>` — so nothing above this class knows which of
/// the two is serving, and moving to S3 later is a copy plus a config change.
@Injectable()
export class DocumentStorageService {
  private readonly logger = new Logger(DocumentStorageService.name);

  /// One file may not exceed this. Large enough for a scanned multi-page
  /// certificate, small enough that a request is read into memory without
  /// thought — the upload route buffers, so this is also the memory ceiling.
  static readonly maxBytes = 10 * 1024 * 1024;

  /// What a council certificate or a photo ID actually arrives as. Anything
  /// else is refused at the door rather than stored and puzzled over by a
  /// reviewer whose browser will not render it.
  static readonly allowedMimeTypes: readonly string[] = [
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/gif',
    'image/webp',
    'image/bmp',
    'image/tiff',
    'image/heic',
    'image/heif',
  ];

  constructor(@InjectConnection() private readonly connection: Connection) {}

  private bucket(): mongo.GridFSBucket {
    const db = this.connection.db;

    if (!db) {
      // Only reachable before the connection opens. Thrown rather than awaited
      // so a request never hangs on a database that is not there.
      throw new Error('The database connection is not open yet.');
    }

    return new mongo.GridFSBucket(db, { bucketName: 'doctor_documents' });
  }

  /// What a photograph may be. A subset of [allowedMimeTypes]: an avatar is
  /// rendered in an `Image` widget, and a PDF there is a broken box.
  static readonly allowedImageMimeTypes: readonly string[] = [
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/heic',
    'image/heif',
  ];

  /// The key a file for `ownerId` is stored under.
  ///
  /// The server chooses it, never the client. The app used to send a path and
  /// a storage policy had to defend against it naming someone else's folder;
  /// deriving it from the bearer token removes the question.
  ///
  /// [folder] separates the two things this store holds. Registration paperwork
  /// is reviewed by an administrator and kept for the life of the account; an
  /// avatar is replaced whenever its owner feels like it. Same bucket, distinct
  /// prefixes, so `ownedBy` cannot be satisfied by a key from the other kind.
  static keyFor(
    ownerId: string,
    fileName: string,
    folder: StorageFolder = 'doctors',
  ): string {
    return `${folder}/${ownerId}/${safeFileName(fileName)}`;
  }

  /// True when `key` names a file this service stored for `ownerId`.
  static ownedBy(
    key: string,
    ownerId: string,
    folder: StorageFolder = 'doctors',
  ): boolean {
    return key.startsWith(`${folder}/${ownerId}/`);
  }

  /// Writes one file and answers with its storage key.
  ///
  /// A second upload under the same name does not overwrite: GridFS keeps both
  /// as revisions and reads return the newest. An audit trail that can point at
  /// the file as it was when a reviewer accepted it is worth the disk.
  async store(options: {
    ownerId: string;
    fileName: string;
    mimeType: string;
    bytes: Buffer;
    /// Which prefix the key goes under. Defaults to registration paperwork,
    /// which is what every existing caller stores.
    folder?: StorageFolder;
    /// Refuse anything that is not a photograph. Set for an avatar, where a
    /// PDF would be stored happily and then fail to render for everyone who
    /// looked at it.
    imagesOnly?: boolean;
  }): Promise<string> {
    const { ownerId, bytes } = options;
    const folder = options.folder ?? 'doctors';
    const fileName = safeFileName(options.fileName);

    if (bytes.byteLength === 0) {
      throw new BadRequestException({
        code: 'file_empty',
        message: 'That file is empty. Try again.',
      });
    }

    if (bytes.byteLength > DocumentStorageService.maxBytes) {
      throw new PayloadTooLargeException({
        code: 'file_too_large',
        message: 'That file is larger than 10 MB. Try a smaller scan.',
      });
    }

    // Read off the bytes, not off the request. Two reasons, and the first is
    // why an upload from the app used to be refused outright: Dart's
    // `MultipartFile.fromPath` sets no content type, so every real upload
    // arrives as `application/octet-stream` — the declared type is not merely
    // untrustworthy here, it is absent. The second is that this type ends up on
    // a `content-type` header the reviewer's browser acts on, and a client
    // should not get to decide how its file is interpreted.
    const mimeType = detectMimeType(bytes, fileName, options.mimeType);

    if (!mimeType) {
      throw new BadRequestException({
        code: 'file_type_unsupported',
        message: 'Upload a PDF or a photo (JPG, PNG, WEBP or HEIC).',
      });
    }

    if (
      options.imagesOnly === true &&
      !DocumentStorageService.allowedImageMimeTypes.includes(mimeType)
    ) {
      throw new BadRequestException({
        code: 'file_type_unsupported',
        message: 'Choose a photo (JPG, PNG, WEBP or HEIC).',
      });
    }

    const key = DocumentStorageService.keyFor(ownerId, fileName, folder);

    // Encrypted before it reaches the database, so a dump or a leaked
    // connection string does not hand over certificates, reports or photos.
    // The seal (IV and tag) sits in the file's metadata; see `data-cipher.ts`.
    const sealed = sealFile(bytes);

    await new Promise<void>((resolve, reject) => {
      const upload = this.bucket().openUploadStream(key, {
        contentType: mimeType,
        metadata: {
          ownerId,
          fileName,
          mimeType,
          uploadedAt: new Date(),
          ...(sealed ? { seal: sealed.seal } : {}),
        },
      });

      Readable.from(sealed?.bytes ?? bytes)
        .pipe(upload)
        .on('error', reject)
        .on('finish', () => resolve());
    });

    this.logger.log(`stored ${key} (${bytes.byteLength} bytes, ${mimeType})`);

    return key;
  }

  /// Whether a file is behind this key. Cheap — reads the files collection, not
  /// the chunks.
  async has(key: string): Promise<boolean> {
    return (await this.newest(key)) !== null;
  }

  /// What is known about the newest revision, without opening it.
  ///
  /// Separate from `open` because the submit path wants the size and type of
  /// what was actually stored and no bytes at all — opening a stream only to
  /// destroy it is a download this service should never start.
  async stat(key: string): Promise<StoredDocumentInfo | null> {
    const file = await this.newest(key);
    if (!file) return null;

    return {
      fileName: (file.metadata?.fileName as string | undefined) ?? lastSegment(key),
      mimeType: file.contentType ?? 'application/octet-stream',
      sizeBytes: file.length,
      uploadedAt: file.uploadDate,
    };
  }

  /// Opens the newest revision for reading, or null when nothing is stored.
  ///
  /// Returns a stream rather than a buffer: a reviewer opening a 10 MB scan
  /// should not cost the API 10 MB of heap for the duration of the download.
  async open(key: string): Promise<StoredDocument | null> {
    const file = await this.newest(key);
    if (!file) return null;

    const raw = this.bucket().openDownloadStream(file._id);
    const seal: unknown = file.metadata?.seal;

    return {
      // Decrypted on the way out. Files stored before encryption have no seal
      // and are read as they are.
      stream: isFileSeal(seal) ? decryptStream(raw, seal) : raw,
      fileName: (file.metadata?.fileName as string | undefined) ?? lastSegment(key),
      mimeType: file.contentType ?? 'application/octet-stream',
      sizeBytes: file.length,
      uploadedAt: file.uploadDate,
    };
  }

  /// Removes every revision behind `key`.
  ///
  /// Only ever called for an avatar. Registration paperwork is not deletable by
  /// design: a reviewer's decision has to keep pointing at the file it was made
  /// about, and a doctor able to remove the document after approval would be
  /// able to remove the evidence for it.
  async remove(key: string): Promise<void> {
    const files = await this.bucket().find({ filename: key }).toArray();

    for (const file of files) {
      // One at a time, and failures swallowed per file: a revision that has
      // already gone is the outcome being asked for, not an error.
      try {
        await this.bucket().delete(file._id);
      } catch (error) {
        this.logger.warn(`could not delete ${key}: ${String(error)}`);
      }
    }

    this.logger.log(`removed ${files.length} revision(s) of ${key}`);
  }

  private async newest(key: string): Promise<mongo.GridFSFile | null> {
    const [file] = await this.bucket()
      .find({ filename: key })
      .sort({ uploadDate: -1 })
      .limit(1)
      .toArray();

    return file ?? null;
  }
}

/// The kinds of file this store holds, and the prefix each goes under.
///
/// The prefix is not decoration: `ownedBy` is a string comparison against it,
/// so a patient's report cannot be read through a route that checks ownership
/// of an avatar, and neither can be read through the doctor's.
export type StorageFolder = 'doctors' | 'avatars' | 'reports';

export interface StoredDocumentInfo {
  readonly fileName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly uploadedAt: Date;
}

export interface StoredDocument extends StoredDocumentInfo {
  readonly stream: NodeJS.ReadableStream;
}

/// What a file actually is, or null when it is nothing this store accepts.
///
/// Three sources in descending order of trust:
///
///  1. **The bytes.** A signature cannot be got wrong by a client that never
///     set one, and cannot be lied about by one that did.
///  2. **The extension**, for the formats with no usable magic number — HEIC
///     from an iPhone is the case that matters, since its `ftyp` brand list is
///     long enough that missing one would reject a real certificate.
///  3. **What the caller declared**, last, and only if it is a type this store
///     accepts anyway.
function detectMimeType(
  bytes: Buffer,
  fileName: string,
  declared: string | undefined,
): string | null {
  const sniffed = sniff(bytes);
  if (sniffed) return sniffed;

  const byExtension = MIME_BY_EXTENSION[extensionOf(fileName)];
  if (byExtension) return byExtension;

  const claimed = (declared ?? '').split(';')[0].trim().toLowerCase();
  return DocumentStorageService.allowedMimeTypes.includes(claimed) ? claimed : null;
}

/// Magic numbers. Deliberately short — enough to tell the accepted formats
/// apart, not a general-purpose file type library.
function sniff(bytes: Buffer): string | null {
  const starts = (...signature: number[]) =>
    bytes.length >= signature.length &&
    signature.every((byte, index) => bytes[index] === byte);

  if (starts(0x25, 0x50, 0x44, 0x46)) return 'application/pdf'; // %PDF
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'image/gif'; // GIF8
  if (starts(0x42, 0x4d)) return 'image/bmp'; // BM
  if (starts(0x49, 0x49, 0x2a, 0x00) || starts(0x4d, 0x4d, 0x00, 0x2a)) return 'image/tiff';

  // RIFF....WEBP — the size sits between the two markers.
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp';
  }

  // ISO base media: `ftyp` at offset 4, then a brand. Covers what an iPhone
  // produces for a photo of a certificate.
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('latin1');
    if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) {
      return brand.startsWith('mif') || brand.startsWith('msf') ? 'image/heif' : 'image/heic';
    }
  }

  return null;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  heic: 'image/heic',
  heif: 'image/heif',
};

function extensionOf(fileName: string): string {
  const parts = fileName.split('.');
  return parts.length > 1 ? parts.pop()!.toLowerCase() : '';
}

/// Strips everything that would let a name escape its folder or confuse a
/// `content-disposition` header. The name is the doctor's, so it is kept
/// readable — a reviewer recognises `mmc-registration.pdf` and does not
/// recognise a uuid.
function safeFileName(value: string): string {
  const base = lastSegment(value).replace(/[^\w.\- ]+/g, '_').trim();
  const trimmed = base.replace(/^\.+/, '').slice(0, 120);
  return trimmed || 'document';
}

function lastSegment(value: string): string {
  return value.split(/[\/]/).pop() ?? value;
}

/// [raw] decrypted. A read or decryption error, including a file altered in
/// storage, ends the returned stream with that error.
function decryptStream(raw: NodeJS.ReadableStream, seal: FileSeal): NodeJS.ReadableStream {
  const decipher = openSealStream(seal);
  raw.on('error', (error: Error) => decipher.destroy(error));
  return raw.pipe(decipher);
}
