import {
  REQUIRED_DOCUMENTS,
  type Doctor,
  type DocumentType,
} from '@/database/schemas/doctor.schema';

/// Why a registration cannot be approved yet, as sentences fit to show.
///
/// A port of `approvalBlockers()` in
/// consultation_admin/src/features/doctor-review/domain/entities/doctor-review.ts, and the
/// duplication is deliberate. The console disables its approve button using its
/// copy, but a disabled button is a courtesy to the reviewer, not an
/// authorisation check — anyone can POST to the approve endpoint directly. This
/// copy is the one that decides.
///
/// The rule: an application flips to approved only once **every required
/// document has been accepted on its own**. Nothing lets a reviewer approve a
/// doctor whose degree certificate they never opened — that is the difference
/// between a review and a rubber stamp.
///
/// That rule is currently suspended — see `DOCUMENTS_BLOCK_APPROVAL` below.
export const DOCUMENT_LABELS: Record<DocumentType, string> = {
  degree: 'Medical degree certificate',
  registration: 'Council registration',
  id_proof: 'Government photo ID',
  photo: 'Profile photograph',
  // Not in `REQUIRED_DOCUMENTS`, and must not be: a certificate is something a
  // doctor adds to an already-approved profile, so requiring one would block
  // every registration on a document the form does not collect. It is here only
  // so the queue can name one when a reviewer is deciding on it.
  certificate: 'Additional certificate',
};

/// Whether the documents in `REQUIRED_DOCUMENTS` actually block an approval, as
/// opposed to merely being expected.
///
/// Temporarily `false`. Doctors are reaching the queue with no certificate
/// attached and with this `true` none of them could be approved at all — the
/// refusal below is a 409 the console cannot talk its way past, so the queue
/// simply stopped moving. Turned off, the reviewer carries the judgement: the
/// console still shows what is outstanding, it just no longer disables the
/// button, and the approval is recorded against their name like any other.
///
/// Flip back to `true` once the app's onboarding form makes the upload
/// unavoidable, and flip the console's copy —
/// `DOCUMENTS_BLOCK_APPROVAL` in consultation_admin/src/features/doctor-review/domain/entities/doctor-review.ts —
/// in the same change. This one is the copy that decides; that one only decides
/// what the reviewer is shown.
export const DOCUMENTS_BLOCK_APPROVAL = false;

export function approvalBlockers(doctor: Doctor): string[] {
  if (!DOCUMENTS_BLOCK_APPROVAL) return [];

  const blockers: string[] = [];

  for (const type of REQUIRED_DOCUMENTS) {
    const document = doctor.documents.find((candidate) => candidate.type === type);

    if (!document) {
      blockers.push(`${DOCUMENT_LABELS[type]} has not been uploaded.`);
      continue;
    }

    if (document.review.decision === 'pending') {
      blockers.push(`${DOCUMENT_LABELS[type]} has not been reviewed yet.`);
    }

    if (document.review.decision === 'rejected') {
      blockers.push(`${DOCUMENT_LABELS[type]} was rejected.`);
    }
  }

  return blockers;
}

export function canApprove(doctor: Doctor): boolean {
  return approvalBlockers(doctor).length === 0;
}
