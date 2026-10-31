import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';

import {
  Consultation,
  type ConsultationDoc,
} from '@/database/schemas/consultation.schema';
import {
  Notification,
  type NotificationDoc,
  type NotificationKind,
} from '@/database/schemas/notification.schema';
import { PushService } from '@/push/push.service';

import {
  REMINDER_LEAD_MINUTES,
  bookingCopy,
  reminderCopy,
} from './appointment-copy';

/// One notification as the app reads it. Matches what
/// `ApiNotificationRemoteDataSource` parses, field for field.
export interface NotificationJson {
  id: string;
  kind: NotificationKind;
  title: string;
  body: string;
  createdAt: string;
  showAfter?: string;
  read: boolean;
  consultationId?: string;
  startsAt?: string;
}

/// Which side's rows to read, from an untrusted query string. Anything but the
/// two known roles reads as "both", which is what the list returned before the
/// filter existed.
export function roleFilter(
  value: string | undefined,
): 'patient' | 'doctor' | undefined {
  return value === 'patient' || value === 'doctor' ? value : undefined;
}

/// Who a booking is between, as the copy needs them.
export interface BookingParties {
  consultationId: Types.ObjectId | string;
  startsAt: Date;
  patientUserId: Types.ObjectId;

  /// What the doctor's notification calls the patient — their alias when the
  /// consultation is anonymous, which is the only name the doctor is owed.
  patientName: string;

  doctorUserId: Types.ObjectId | null;
  doctorName: string;
}

/// The notifications both apps read, and the pushes both phones receive.
///
/// The gap this closes: booking a slot used to write a consultation row and
/// nothing else. Neither side was told — not by push, because nothing sent one,
/// and not in-app, because the notification list lived in the Flutter process's
/// memory and never left the handset that did the booking. A 9 AM appointment
/// booked the night before reached nobody.
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    @InjectModel(Notification.name)
    private readonly notifications: Model<NotificationDoc>,
    @InjectModel(Consultation.name)
    private readonly consultations: Model<ConsultationDoc>,
    private readonly push: PushService,
  ) {}

  /// How stale a due notification may be and still be worth pushing.
  ///
  /// Without this, an API that had been down for a day would come back up and
  /// fire every missed reminder at once — a phone buzzing eleven times about
  /// appointments that have already been and gone. Past this the row still
  /// appears in the in-app list, where it reads as history; it just does not
  /// interrupt anybody.
  private static readonly pushStaleAfterMs = 20 * 60_000;

  // --- Writing --------------------------------------------------------------

  /// Files everything a new booking has to say, to **both** sides.
  ///
  /// Ten rows: a confirmation and four reminders each, for the patient and for
  /// the doctor. All written now, with the moment each becomes due stamped on
  /// it — nothing here is a timer, because a timer dies with the process and no
  /// process of ours is guaranteed to be alive at 08:30 on the day.
  ///
  /// Never throws. A booking that succeeded must not be reported as failed
  /// because its confirmation could not be filed; the appointment exists either
  /// way and is on both appointment lists.
  async announceBooking(parties: BookingParties): Promise<void> {
    try {
      const consultationId = new Types.ObjectId(String(parties.consultationId));
      const startsAt = parties.startsAt;

      const sides: Array<{
        userId: Types.ObjectId | null;
        role: 'patient' | 'doctor';
        counterpart: string;
      }> = [
        {
          userId: parties.patientUserId,
          role: 'patient',
          counterpart: parties.doctorName,
        },
        {
          userId: parties.doctorUserId,
          role: 'doctor',
          counterpart: parties.patientName,
        },
      ];

      const rows: Array<Partial<Notification>> = [];

      for (const side of sides) {
        // A doctor record with no user account behind it cannot be rung and
        // cannot sign in to read a list. Skipped rather than written against a
        // null id, which is a row no query would ever return to anybody.
        if (!side.userId) continue;

        const isDoctor = side.role === 'doctor';
        const confirmation = bookingCopy(isDoctor, side.counterpart, startsAt);

        rows.push({
          userId: side.userId,
          role: side.role,
          kind: 'booking_confirmed',
          title: confirmation.title,
          body: confirmation.body,
          consultationId,
          startsAt,
          showAfter: new Date(),
          dedupeKey: `booking-${String(consultationId)}`,
        });

        for (const minutes of REMINDER_LEAD_MINUTES) {
          const due = new Date(startsAt.getTime() - minutes * 60_000);

          // A slot booked twenty minutes before it starts has already missed
          // its thirty-minute reminder. Writing it anyway would push it the
          // instant the sweeper next ran — one buzz saying "in 30 minutes"
          // about something 20 minutes away. The 15, 5 and 2 still land.
          if (due.getTime() <= Date.now()) continue;

          const copy = reminderCopy(isDoctor, side.counterpart, minutes);

          rows.push({
            userId: side.userId,
            role: side.role,
            // The last one is not a reminder any more, it is the door opening,
            // and the app routes it to the call rather than to the list.
            kind:
              minutes <= 2 ? 'consultation_starting' : 'consultation_reminder',
            title: copy.title,
            body: copy.body,
            consultationId,
            startsAt,
            showAfter: due,
            // Keyed by lead as well as by consultation, or the four would
            // collide on one key and only the first would ever be written.
            dedupeKey: `reminder-${minutes}-${String(consultationId)}`,
          });
        }
      }

      if (rows.length === 0) return;

      // Unordered, so one duplicate does not abandon the rest of the batch. The
      // duplicates are the unique index doing its job — `announceBooking` is
      // safe to call twice, and the second call writes nothing.
      await this.notifications.insertMany(rows, { ordered: false });

      this.logger.log(
        `booking ${String(consultationId)}: ${rows.length} notification(s) filed`,
      );
    } catch (error) {
      // A duplicate-key error means the rows are already there, which is the
      // outcome we wanted. Anything else is worth a line but not a failed
      // booking — and the confirmation below still goes out for whatever did
      // get written.
      if ((error as { code?: number }).code !== 11000) {
        this.logger.warn(
          `could not file booking notifications: ${String(error)}`,
        );
        return;
      }
    }

    // The confirmation is due the moment it is written, so it goes out now
    // rather than waiting for a sweep. Awaited: a booking response is not worth
    // much to a patient whose phone stays silent for the next half minute.
    await this.deliverDue();
  }

  /// Drops everything still pending for a consultation that is no longer
  /// happening.
  ///
  /// The sweeper checks the consultation's status before it pushes, so a
  /// cancelled appointment never buzzes a phone either way. This is about the
  /// *list*: without it, "Consultation in 30 minutes" would still surface on
  /// the notifications page for an appointment called off last week. Rows
  /// already delivered are left alone — they are history, and history does not
  /// change because the appointment did.
  async dropPending(consultationId: Types.ObjectId | string): Promise<void> {
    try {
      const { deletedCount } = await this.notifications
        .deleteMany({
          consultationId: new Types.ObjectId(String(consultationId)),
          pushedAt: null,
        })
        .exec();

      if (deletedCount) {
        this.logger.log(
          `consultation ${String(consultationId)}: ` +
            `${deletedCount} pending notification(s) dropped`,
        );
      }
    } catch (error) {
      this.logger.warn(`could not drop notifications: ${String(error)}`);
    }
  }

  // --- Reading --------------------------------------------------------------

  /// One person's notifications: everything already due, most recent first.
  ///
  /// Filtered here rather than in the app. A phone whose clock is a day fast
  /// would otherwise show Thursday's reminder on Wednesday, and the server's
  /// clock is the one the appointment was booked against.
  ///
  /// [role] narrows it to one side's rows, for an account that is both a
  /// patient and a doctor.
  async listFor(
    userId: Types.ObjectId,
    role?: 'patient' | 'doctor',
  ): Promise<NotificationJson[]> {
    const rows = await this.notifications
      .find({
        userId,
        showAfter: { $lte: new Date() },
        ...(role ? { role } : {}),
      })
      .sort({ showAfter: -1 })
      .limit(100)
      .lean()
      .exec();

    return rows.map((row) => ({
      id: String(row._id),
      kind: row.kind,
      title: row.title,
      body: row.body,
      createdAt: (
        (row as { createdAt?: Date }).createdAt ?? row.showAfter
      ).toISOString(),
      showAfter: row.showAfter.toISOString(),
      read: row.readAt != null,
      ...(row.consultationId
        ? { consultationId: String(row.consultationId) }
        : {}),
      ...(row.startsAt ? { startsAt: row.startsAt.toISOString() } : {}),
    }));
  }

  /// Marks one read. Scoped to the owner, so an id guessed off another account
  /// matches nothing rather than clearing somebody else's badge.
  async markRead(userId: Types.ObjectId, id: string): Promise<void> {
    if (!Types.ObjectId.isValid(id)) return;

    await this.notifications
      .updateOne(
        { _id: new Types.ObjectId(id), userId, readAt: null },
        { readAt: new Date() },
      )
      .exec();
  }

  /// [role] keeps "mark all read" on one side from clearing the other side's
  /// badge.
  async markAllRead(
    userId: Types.ObjectId,
    role?: 'patient' | 'doctor',
  ): Promise<void> {
    await this.notifications
      .updateMany(
        { userId, readAt: null, ...(role ? { role } : {}) },
        { readAt: new Date() },
      )
      .exec();
  }

  // --- Delivering -----------------------------------------------------------

  /// Sends every notification that has come due and not gone out yet.
  ///
  /// Run on a short interval by `NotificationsScheduler`, and directly by
  /// [announceBooking] so a confirmation does not wait for the next tick.
  /// Returns how many were pushed, which is what the scheduler logs.
  async deliverDue(): Promise<number> {
    const now = new Date();
    const floor = new Date(
      now.getTime() - NotificationsService.pushStaleAfterMs,
    );

    // Nothing to deliver with. Returning before the claim below is what makes
    // this recoverable: a deployment that is missing FIREBASE_SERVICE_ACCOUNT
    // leaves its reminders unclaimed rather than stamping them sent, so adding
    // the key and restarting delivers everything still inside the window
    // instead of finding a day's worth already marked as gone out.
    if (!this.push.isConfigured) {
      await this.retirePastDue(floor);
      return 0;
    }

    const due = await this.notifications
      .find({ pushedAt: null, showAfter: { $lte: now, $gte: floor } })
      .sort({ showAfter: 1 })
      .limit(200)
      .exec();

    let sent = 0;

    for (const row of due) {
      // The claim. Matching on `pushedAt: null` is what makes this safe to run
      // in more than one process: whichever instance updates the row first owns
      // the send, and the other's update matches nothing and it moves on.
      const claimed = await this.notifications
        .findOneAndUpdate(
          { _id: row._id, pushedAt: null },
          { pushedAt: new Date() },
        )
        .exec();

      if (!claimed) continue;

      if (!(await this.stillWorthSending(row))) continue;

      const ok = await this.push.sendAppointment(row.userId, {
        consultationId: String(row.consultationId ?? ''),
        kind: row.kind,
        title: row.title,
        body: row.body,
        startsAt: row.startsAt?.toISOString() ?? null,
        notificationId: String(row._id),
      });

      if (ok) sent += 1;
    }

    await this.retirePastDue(floor);

    return sent;
  }

  /// Whether the appointment this is about still stands.
  ///
  /// Cancelled and completed consultations are the case this exists for: a
  /// patient who called off Thursday's appointment on Tuesday must not be told
  /// on Thursday that it starts in two minutes. Checked at send time rather
  /// than trusted from the row, because the row was written days earlier and
  /// knows nothing about what happened since.
  private async stillWorthSending(row: NotificationDoc): Promise<boolean> {
    if (row.kind === 'booking_confirmed' || row.kind === 'general') return true;
    if (!row.consultationId) return true;

    const consultation = await this.consultations
      .findById(row.consultationId)
      .select('status')
      .lean()
      .exec();

    if (!consultation) return false;

    // `scheduled` is the normal case. The live states are here for the
    // appointment somebody joined early: the two-minute alert for a call
    // already under way is still worth sending to the side that has not joined.
    return (
      consultation.status === 'scheduled' ||
      consultation.status === 'accepted' ||
      consultation.status === 'in_progress'
    );
  }

  /// Stamps notifications that came due while nothing was delivering, so they
  /// stop being re-read on every sweep.
  ///
  /// They keep their place in the in-app list — a missed reminder is still a
  /// record of what was meant to be said — but no phone is buzzed about an
  /// appointment already twenty minutes into the past.
  private async retirePastDue(floor: Date): Promise<void> {
    const { modifiedCount } = await this.notifications
      .updateMany(
        { pushedAt: null, showAfter: { $lt: floor } },
        { pushedAt: new Date() },
      )
      .exec();

    if (modifiedCount) {
      this.logger.warn(
        `${modifiedCount} notification(s) came due while nothing was ` +
          'delivering and were too stale to push',
      );
    }
  }
}
