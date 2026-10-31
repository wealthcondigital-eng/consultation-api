import type { DoctorDoc } from '@/database/schemas/doctor.schema';
import type { VerificationEventDoc } from '@/database/schemas/verification-event.schema';

/// Maps stored documents onto the JSON the clients expect.
///
/// One place, because two endpoints returning subtly different doctor shapes is
/// how a client comes to trust a field that is sometimes absent. Everything is
/// camelCase and every date is an ISO string — the console parses dates with
/// `new Date(...)` and the Flutter data source with `DateTime.tryParse`, both of
/// which want ISO-8601.
///
/// `storageKey` is deliberately **not** in the output. The client asks for a
/// link when it wants to see a file; handing it the object key as well tells it
/// something about the bucket layout it has no use for.
///
/// Bank and payout details are absent for the same reason they are absent from
/// `DoctorReview` on the client: approving credentials is no reason to see where
/// someone's money goes.
export function toDoctorReview(doctor: DoctorDoc) {
  return {
    doctorId: doctor.id,
    fullName: doctor.fullName,
    status: doctor.verification.status,
    submittedAt: iso(doctor.verification.submittedAt),

    medicalDegree: doctor.medicalDegree,
    registrationNumber: doctor.registrationNumber,
    specialty: doctor.specialty,
    state: doctor.state,
    city: doctor.city,
    yearsOfExperience: doctor.yearsOfExperience,

    phone: doctor.phone,
    email: doctor.email,

    verifiedFields: doctor.verifiedFields,

    documents: doctor.documents.map((document) => ({
      // Subdocuments get their own `_id`; the client addresses documents by it.
      id: String((document as unknown as { _id: unknown })._id),
      type: document.type,
      // What the doctor called it, on a certificate they added themselves. It
      // is the claim being reviewed — the reviewer is deciding whether the file
      // supports *this sentence*, which is what will appear on the profile.
      title: document.title ?? null,
      fileName: document.fileName,
      sizeBytes: document.sizeBytes,
      mimeType: document.mimeType,
      source: document.source,
      uploadedAt: iso(document.uploadedAt),
      review: {
        decision: document.review.decision,
        note: document.review.note,
        reviewedByName: document.review.reviewedByName,
        reviewedAt: iso(document.review.reviewedAt),
      },
    })),

    rejectionReason: doctor.verification.rejectionReason,
    reviewedAt: iso(doctor.verification.reviewedAt),
    reviewedByName: doctor.verification.reviewedByName,

    // The Flutter `AdminRemoteDataSource` still models one certificate. Kept
    // populated from the degree document so the phone queue keeps working while
    // per-document review lives only in the console.
    certificatePath: certificate(doctor)?.storageKey ?? null,
    certificateName: certificate(doctor)?.fileName ?? null,
  };
}

function certificate(doctor: DoctorDoc) {
  return doctor.documents.find((document) => document.type === 'degree');
}

export function toVerificationEvent(event: VerificationEventDoc) {
  return {
    id: event.id,
    doctorId: String(event.doctorId),
    doctorName: event.doctorName,
    action: event.action,
    at: iso(event.at),
    actorName: event.actorName,
    documentType: event.documentType,
    note: event.note,
  };
}

function iso(value: Date | null | undefined): string | null {
  return value ? new Date(value).toISOString() : null;
}
