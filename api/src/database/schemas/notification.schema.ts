import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

/// What a notification is telling someone. Mirrors `NotificationKind` in the
/// Flutter app one for one — the app maps these strings, and an unknown value
/// there reads as `general` rather than being dropped.
export type NotificationKind =
  | 'booking_confirmed'
  | 'consultation_reminder'
  | 'consultation_starting'
  | 'general';

/// One thing the platform has to say to one person.
///
/// **Written ahead of time, not sent by a timer.** The four reminders for a
/// Thursday appointment are all written on Monday when the booking is made,
/// each with the moment it becomes due in [showAfter]. That is the whole
/// design: a timer lives in a process, and no process of ours is guaranteed to
/// be alive at 08:30 on a Thursday — but a row with a time on it survives a
/// restart, a redeploy and a crash, and the sweeper picks it up whenever it
/// next runs.
///
/// It also means the record and the push are the same thing. The row is what
/// `GET /notifications` returns *and* what the FCM message was sent from, so
/// the tray and the in-app list can never disagree about what was said.
@Schema({ collection: 'notifications', timestamps: true })
export class Notification {
  /// Whose notification this is — a **user** id, because that is what a device
  /// token is filed against and what the app authenticates as. A booking
  /// writes two sets of these: one for the patient, one for the doctor.
  @Prop({ type: Types.ObjectId, required: true, index: true })
  userId!: Types.ObjectId;

  /// Which app is reading. The same appointment is "you booked this" to a
  /// patient and "somebody booked you" to a doctor, and the copy is written
  /// once at creation rather than re-derived per read.
  @Prop({ type: String, enum: ['patient', 'doctor'], required: true })
  role!: 'patient' | 'doctor';

  @Prop({
    type: String,
    enum: [
      'booking_confirmed',
      'consultation_reminder',
      'consultation_starting',
      'general',
    ],
    required: true,
  })
  kind!: NotificationKind;

  @Prop({ type: String, required: true })
  title!: string;

  @Prop({ type: String, default: '' })
  body!: string;

  /// The consultation this is about, for the row to open and for the sweeper to
  /// check the appointment still stands before reminding anybody of it.
  @Prop({ type: Types.ObjectId, default: null })
  consultationId!: Types.ObjectId | null;

  /// When that consultation starts, for the row to count down to.
  @Prop({ type: Date, default: null })
  startsAt!: Date | null;

  /// When this first becomes relevant. The confirmation is due immediately;
  /// each reminder is due at its own lead before [startsAt].
  @Prop({ type: Date, default: () => new Date(), index: true })
  showAfter!: Date;

  @Prop({ type: Date, default: null })
  readAt!: Date | null;

  /// When the FCM message went out, and the sweeper's claim marker.
  ///
  /// Set by an atomic `findOneAndUpdate` that matches on it still being null,
  /// so two API instances sweeping the same second cannot both send the same
  /// reminder — the second one's update matches nothing and it moves on.
  @Prop({ type: Date, default: null })
  pushedAt!: Date | null;

  /// Stable per (user, thing being said), so writing the same announcement
  /// twice is a no-op rather than a duplicate.
  ///
  /// This is what makes `announce` safe to call from anywhere: a retried
  /// booking request, a redeploy mid-write, or a second call from a route that
  /// was not sure whether the first one landed, all converge on one row.
  @Prop({ type: String, required: true })
  dedupeKey!: string;
}

export type NotificationDoc = HydratedDocument<Notification>;

export const NotificationSchema = SchemaFactory.createForClass(Notification);

/// The list read: one user's notifications, most recently relevant first.
NotificationSchema.index({ userId: 1, showAfter: -1 });

/// The uniqueness that makes `announce` idempotent. Scoped to the user, not
/// global: the patient's and the doctor's copy of the same reminder share a
/// key deliberately, and only differ by whose row it is.
NotificationSchema.index({ userId: 1, dedupeKey: 1 }, { unique: true });

/// The sweeper: everything due that has not gone out yet. Both fields are in
/// the query, so this is the index it runs on rather than a collection scan
/// every thirty seconds.
NotificationSchema.index({ pushedAt: 1, showAfter: 1 });
