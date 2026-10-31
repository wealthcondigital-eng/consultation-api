import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types, isValidObjectId } from 'mongoose';

import {
  Doctor,
  DoctorDoc,
  type ApplicationStatus,
} from '@/database/schemas/doctor.schema';
import {
  VerificationEvent,
  type VerificationAction,
} from '@/database/schemas/verification-event.schema';
import { PushService } from '@/push/push.service';
import type { CurrentAdmin } from '../auth/admin-jwt.guard';
import { approvalBlockers } from './approval-blockers';

/// The shortest rejection reason that is any use to the doctor.
///
/// Matches `DecideDoctorApplication.minReasonLength` in the Flutter app and
/// `MIN_REASON_LENGTH` in the console. All three must agree; this is the copy
/// that is enforced.
export const MIN_REASON_LENGTH = 10;

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;

@Injectable()
export class ReviewService {
  constructor(
    @InjectModel(Doctor.name) private readonly doctors: Model<Doctor>,
    @InjectModel(VerificationEvent.name)
    private readonly events: Model<VerificationEvent>,
    private readonly push: PushService,
  ) {}

  /// The queue. Oldest first — a queue that reorders itself leaves the earliest
  /// applicant waiting longest, so the sort is the server's job rather than
  /// something two clients each decide for themselves.
  async queue(status?: ApplicationStatus): Promise<DoctorDoc[]> {
    const filter = status
      ? { 'verification.status': status }
      : { 'verification.status': { $in: ['under_review', 'changes_requested'] } };

    return this.doctors.find(filter).sort({ 'verification.submittedAt': 1 }).exec();
  }

  /// Doctors with a certificate waiting on a decision.
  ///
  /// A separate list from the registration queue, because these are almost all
  /// **approved** doctors and the registration queue is filtered on status —
  /// so a certificate added after approval would otherwise reach no reviewer at
  /// all, and sit pending on the doctor's profile forever.
  ///
  /// Oldest first, the same order the main queue uses: the longest wait goes
  /// first, whichever list it is on.
  async certificateQueue(): Promise<DoctorDoc[]> {
    return this.doctors
      .find({
        documents: {
          $elemMatch: { type: 'certificate', 'review.decision': 'pending' },
        },
      })
      .sort({ 'verification.submittedAt': 1 })
      .exec();
  }

  /// Counts for the overview tiles.
  ///
  /// Aggregated in the database rather than by fetching the queue and counting
  /// in JavaScript: the console must not have to load every application to say
  /// how many there are.
  async summary() {
    const since = new Date(Date.now() - WEEK);

    const [byStatus, oldest, decidedThisWeek, pendingCertificates] =
      await Promise.all([
      this.doctors.aggregate<{ _id: ApplicationStatus; count: number }>([
        { $group: { _id: '$verification.status', count: { $sum: 1 } } },
      ]),
      this.doctors
        .findOne({ 'verification.status': 'under_review' })
        .sort({ 'verification.submittedAt': 1 })
        .select('verification.submittedAt')
        .lean(),
      this.doctors.aggregate<{ _id: ApplicationStatus; count: number }>([
        {
          $match: {
            'verification.status': { $in: ['approved', 'rejected'] },
            'verification.reviewedAt': { $gte: since },
          },
        },
        { $group: { _id: '$verification.status', count: { $sum: 1 } } },
      ]),
      this.doctors.countDocuments({
        documents: {
          $elemMatch: { type: 'certificate', 'review.decision': 'pending' },
        },
      }),
    ]);

    const count = (rows: { _id: string; count: number }[], status: string) =>
      rows.find((row) => row._id === status)?.count ?? 0;

    const submittedAt = oldest?.verification?.submittedAt;

    return {
      pending: count(byStatus, 'under_review'),
      changesRequested: count(byStatus, 'changes_requested'),
      approvedThisWeek: count(decidedThisWeek, 'approved'),
      rejectedThisWeek: count(decidedThisWeek, 'rejected'),
      oldestWaitingHours: submittedAt
        ? Math.max(0, Math.round((Date.now() - new Date(submittedAt).getTime()) / HOUR))
        : 0,
      // Counted separately from `pending`, which is registrations. Adding the
      // two would make the queue tile promise rows the queue does not hold.
      pendingCertificates,
    };
  }

  async findOne(doctorId: string): Promise<DoctorDoc> {
    if (!isValidObjectId(doctorId)) {
      // An unparseable id is a 404, not a 500. The console links by id, so a
      // stale bookmark should read as "gone", not as a broken server.
      throw new NotFoundException({
        code: 'not_found',
        message: 'That application no longer exists.',
      });
    }

    const doctor = await this.doctors.findById(doctorId);
    if (!doctor) {
      throw new NotFoundException({
        code: 'not_found',
        message: 'That application no longer exists.',
      });
    }

    return doctor;
  }

  // --- Document-level decisions --------------------------------------------

  async decideDocument(
    doctorId: string,
    documentId: string,
    decision: 'accepted' | 'rejected',
    note: string | undefined,
    admin: CurrentAdmin,
  ): Promise<DoctorDoc> {
    // Read first, guarded second. Which guard applies depends on what kind of
    // document this is, and that cannot be known before it is found.
    const doctor = await this.findOne(doctorId);

    const document = doctor.documents.find(
      (candidate) => String((candidate as unknown as { _id: unknown })._id) === documentId,
    );

    if (!document) {
      throw new NotFoundException({
        code: 'not_found',
        message: 'That document is no longer attached.',
      });
    }

    // A certificate a doctor added to their profile is reviewable whatever
    // their application says, and almost always they are already approved —
    // holding it to `requireOpen` would mean no reviewer could ever act on one
    // and every certificate stayed pending forever. The registration's own
    // paperwork still closes with the application: re-deciding a document
    // somebody has already been approved on is not a decision this route makes.
    if (document.type !== 'certificate') this.assertOpen(doctor);

    // A rejection with no note sends the doctor back to the same upload with
    // the same problem. Accepting needs no words.
    const trimmed = note?.trim() ?? '';
    if (decision === 'rejected') this.requireReason(trimmed);

    document.review = {
      decision,
      note: trimmed || null,
      reviewedBy: new Types.ObjectId(admin.id),
      reviewedByName: admin.fullName,
      reviewedAt: new Date(),
    };

    await doctor.save();

    await this.record(doctor, admin, {
      action: decision === 'accepted' ? 'document_accepted' : 'document_rejected',
      documentType: document.type,
      note: trimmed || null,
    });

    return doctor;
  }

  // --- Application-level decisions -----------------------------------------

  async approve(doctorId: string, admin: CurrentAdmin): Promise<DoctorDoc> {
    const doctor = await this.requireOpen(doctorId);

    // The check the console also runs. Repeated here because that one is a
    // disabled button and this one is the decision.
    const blockers = approvalBlockers(doctor);
    if (blockers.length > 0) {
      throw new ConflictException({
        code: 'approval_blocked',
        message: blockers[0],
      });
    }

    doctor.verification.status = 'approved';
    doctor.verification.reviewedAt = new Date();
    doctor.verification.reviewedBy = new Types.ObjectId(admin.id);
    doctor.verification.reviewedByName = admin.fullName;
    // Clears a reason left over from an earlier decision.
    doctor.verification.rejectionReason = null;

    await doctor.save();
    await this.record(doctor, admin, { action: 'approved', note: null });

    // Most doctors close the app while they wait, so this is how they find out.
    // Not awaited: the reviewer's console should not hang on FCM.
    if (doctor.userId) {
      void this.push.sendRegistrationDecision(doctor.userId, 'approved');
    }

    return doctor;
  }

  reject(doctorId: string, reason: string, admin: CurrentAdmin) {
    return this.close(doctorId, 'rejected', reason, admin);
  }

  requestChanges(doctorId: string, reason: string, admin: CurrentAdmin) {
    return this.close(doctorId, 'changes_requested', reason, admin);
  }

  private async close(
    doctorId: string,
    status: Extract<ApplicationStatus, 'rejected' | 'changes_requested'>,
    reason: string,
    admin: CurrentAdmin,
  ): Promise<DoctorDoc> {
    const doctor = await this.requireOpen(doctorId);
    const trimmed = this.requireReason(reason);

    doctor.verification.status = status;
    doctor.verification.rejectionReason = trimmed;
    doctor.verification.reviewedAt = new Date();
    doctor.verification.reviewedBy = new Types.ObjectId(admin.id);
    doctor.verification.reviewedByName = admin.fullName;

    await doctor.save();

    await this.record(doctor, admin, {
      action: status === 'rejected' ? 'rejected' : 'changes_requested',
      note: trimmed,
    });

    // The same push as an approval, so a doctor waiting with the app closed
    // hears either answer. Not awaited, for the same reason.
    if (doctor.userId) {
      void this.push.sendRegistrationDecision(doctor.userId, status, trimmed);
    }

    return doctor;
  }

  // --- Audit trail ---------------------------------------------------------

  async eventsFor(doctorId?: string) {
    const filter =
      doctorId && isValidObjectId(doctorId)
        ? { doctorId: new Types.ObjectId(doctorId) }
        : {};

    return this.events.find(filter).sort({ at: -1 }).limit(200).exec();
  }

  /// Appends to the audit trail. There is deliberately no update or delete
  /// counterpart anywhere in this service.
  private async record(
    doctor: DoctorDoc,
    admin: CurrentAdmin,
    entry: { action: VerificationAction; note: string | null; documentType?: string },
  ) {
    await this.events.create({
      doctorId: doctor._id,
      doctorName: doctor.fullName,
      action: entry.action,
      actorId: new Types.ObjectId(admin.id),
      actorName: admin.fullName,
      documentType: entry.documentType ?? null,
      note: entry.note,
    });
  }

  // --- Guards --------------------------------------------------------------

  /// Loads an application that is still open to decisions.
  ///
  /// 409 rather than 403 for a closed one: the caller was allowed to ask, the
  /// record has simply moved on — usually because another reviewer got there
  /// first, which is exactly what the console's message for 409 says.
  private async requireOpen(doctorId: string): Promise<DoctorDoc> {
    const doctor = await this.findOne(doctorId);
    this.assertOpen(doctor);

    return doctor;
  }

  private assertOpen(doctor: DoctorDoc): void {
    const status = doctor.verification.status;

    if (status !== 'under_review' && status !== 'changes_requested') {
      throw new ConflictException({
        code: 'already_decided',
        message: 'Someone else has already decided this application.',
      });
    }
  }

  private requireReason(reason: string): string {
    const trimmed = reason.trim();

    if (trimmed.length < MIN_REASON_LENGTH) {
      throw new BadRequestException({
        code: 'reason_too_short',
        message: `Give a reason the doctor can act on, of at least ${MIN_REASON_LENGTH} characters.`,
      });
    }

    return trimmed;
  }
}
