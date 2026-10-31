import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { AppConfiguration } from '@/common/configuration';
import type { DoctorDoc } from '@/database/schemas/doctor.schema';
import { DocumentStorageService } from '@/documents/document-storage.service';

/// Mints a short-lived link to one stored document.
///
/// The bucket is private, so a presigned URL is the only way to see a file. The
/// link is never stored and never embedded in a cached response: it expires in
/// minutes, and a copied URL should not outlive the review.
///
/// Three stores, tried in that order:
///
///  1. **GridFS**, where `DocumentStorageService` puts what a doctor uploads
///     from the app today. Served by this API behind the same admin token as
///     everything else, so it needs no presigning.
///  2. **The bucket**, once `DOCUMENTS_BUCKET` is set — spreadsheet row 15,
///     waiting on the CTO. Preferred for anything that has been copied across.
///  3. **A development placeholder**, for the seeded records whose files were
///     never real. It says so on its face rather than pretending to have a file
///     it has not got.
@Injectable()
export class DocumentUrlService {
  private readonly logger = new Logger(DocumentUrlService.name);
  private warned = false;

  constructor(
    private readonly config: ConfigService<AppConfiguration, true>,
    private readonly storage: DocumentStorageService,
  ) {}

  async urlFor(doctor: DoctorDoc, documentId: string): Promise<string> {
    const document = doctor.documents.find(
      (candidate) => String((candidate as unknown as { _id: unknown })._id) === documentId,
    );

    if (!document) {
      throw new NotFoundException({
        code: 'not_found',
        message: 'That document is no longer attached.',
      });
    }

    // GridFS first. A file uploaded from the app lives here whatever the bucket
    // setting says, and a record that has one should never fall through to a
    // placeholder telling the reviewer there is nothing to see.
    if (await this.storage.has(document.storageKey)) {
      return `/admin/doctors/${doctor.id}/documents/${documentId}/file`;
    }

    const bucket = this.config.get('documents.bucket', { infer: true });

    if (!bucket) {
      if (!this.warned) {
        this.logger.warn(
          'DOCUMENTS_BUCKET is not set — serving placeholder document links. ' +
            'Set it, AWS_REGION and credentials to presign real files.',
        );
        this.warned = true;
      }

      // Served by this API, guarded by the same admin token as everything else.
      return `/admin/doctors/${doctor.id}/documents/${documentId}/placeholder`;
    }

    // Real presigning, once the bucket exists. Deliberately left as the one
    // unimplemented branch rather than guessed at: the SDK call is three lines,
    // but the credentials, region and key layout are the CTO's to decide, and a
    // wrong guess here fails at runtime in production rather than at boot.
    //
    //   const client = new S3Client({ region });
    //   return getSignedUrl(client, new GetObjectCommand({
    //     Bucket: bucket, Key: document.storageKey,
    //   }), { expiresIn: this.config.get('documents.linkLifetimeSeconds') });
    throw new NotFoundException({
      code: 'storage_not_wired',
      message:
        'Document storage is configured but presigning is not implemented yet. ' +
        'See DocumentUrlService.',
    });
  }

  /// A stand-in page, so a reviewer clicking "View document" sees something
  /// real-shaped while the bucket is pending. Development only — it is never
  /// reached once `DOCUMENTS_BUCKET` is set.
  placeholderSvg(doctor: DoctorDoc, documentId: string): string {
    const document = doctor.documents.find(
      (candidate) => String((candidate as unknown as { _id: unknown })._id) === documentId,
    );

    const escape = (value: string) =>
      value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 620 860" width="620" height="860" font-family="Inter, system-ui, sans-serif">
  <rect width="620" height="860" fill="#ffffff"/>
  <rect x="0" y="0" width="620" height="8" fill="#4a90d9"/>
  <text x="48" y="96" font-size="13" font-weight="700" letter-spacing="1.6" fill="#9ca3af">SPECIMEN — NO DOCUMENT BUCKET CONFIGURED</text>
  <text x="48" y="150" font-size="28" font-weight="800" fill="#111827">${escape(document?.fileName ?? 'document')}</text>
  <text x="48" y="188" font-size="17" fill="#6b7280">${escape(doctor.fullName)}</text>
  <line x1="48" y1="220" x2="572" y2="220" stroke="#e5e7eb"/>
  <text x="48" y="262" font-size="14" fill="#374151">Registration no. ${escape(doctor.registrationNumber ?? 'not given')}</text>
  <text x="48" y="292" font-size="14" fill="#374151">Stored key: ${escape(document?.storageKey ?? '—')}</text>
  <rect x="48" y="340" width="524" height="330" rx="12" fill="#f8fafc" stroke="#e5e7eb"/>
  <text x="310" y="495" font-size="15" fill="#9ca3af" text-anchor="middle">Set DOCUMENTS_BUCKET and AWS credentials to serve</text>
  <text x="310" y="521" font-size="15" fill="#9ca3af" text-anchor="middle">the real file through a presigned link.</text>
</svg>`;
  }
}
