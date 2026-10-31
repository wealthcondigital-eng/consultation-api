import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

/// One entry in the append-only record of what reviewers did.
///
/// Never updated and never deleted, and the service exposes no method that
/// could. This is medical credentialing: you will be asked who approved a given
/// doctor, when, and on the strength of which documents. A mutable
/// `verification.reviewedBy` field answers only the most recent third of that
/// question.
export type VerificationAction =
  | 'submitted'
  | 'document_accepted'
  | 'document_rejected'
  | 'changes_requested'
  | 'approved'
  | 'rejected'
  | 'reopened';

@Schema({ collection: 'verification_events', timestamps: { createdAt: 'at', updatedAt: false } })
export class VerificationEvent {
  @Prop({ type: Types.ObjectId, ref: 'Doctor', required: true, index: true })
  doctorId!: Types.ObjectId;

  /// Denormalised so the trail reads correctly even if the doctor record is
  /// later renamed. An audit entry is a record of what was true at the time.
  @Prop({ required: true })
  doctorName!: string;

  @Prop({
    required: true,
    enum: [
      'submitted',
      'document_accepted',
      'document_rejected',
      'changes_requested',
      'approved',
      'rejected',
      'reopened',
    ],
  })
  action!: VerificationAction;

  @Prop({ type: Types.ObjectId, ref: 'AdminUser', default: null })
  actorId!: Types.ObjectId | null;

  /// Null for `submitted` — the doctor did that, not an administrator.
  @Prop({ type: String, default: null })
  actorName!: string | null;

  @Prop({ type: String, default: null })
  documentType!: string | null;

  @Prop({ type: String, default: null })
  note!: string | null;

  /// Set by the `createdAt` alias in the schema options.
  at!: Date;
}

export type VerificationEventDoc = HydratedDocument<VerificationEvent>;
export const VerificationEventSchema = SchemaFactory.createForClass(VerificationEvent);

// The audit page reads newest first, globally and per doctor.
VerificationEventSchema.index({ at: -1 });
VerificationEventSchema.index({ doctorId: 1, at: -1 });
