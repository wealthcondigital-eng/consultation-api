import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import {
  cert,
  initializeApp,
  type App,
  type ServiceAccount,
} from 'firebase-admin/app';
import {
  getMessaging,
  type Aps,
  type BatchResponse,
} from 'firebase-admin/messaging';
import { Model, Types } from 'mongoose';

import {
  DeviceToken,
  type DeviceTokenDoc,
} from '@/database/schemas/device-token.schema';

/// What a call push carries.
///
/// Everything the phone needs to draw a ringing screen **without asking the
/// server anything** — the app may be starting from cold with no session in
/// memory, and a notification that has to make an authenticated round trip
/// before it can show a name is a notification that shows nothing for two
/// seconds and then rings for a stranger.
export interface CallPush {
  consultationId: string;
  channelId: string;
  mode: string;
  callerName: string;
  concern?: string | null;

  /// How long the caller will wait. The handset stops ringing on its own when
  /// this runs out, so a missed call does not buzz forever in a pocket.
  ringSeconds: number;
}

/// Why a doctor's phone should stop ringing.
///
/// `cancelled` — the patient gave up. `timeout` — it rang out and moved on.
/// `declined` — this doctor turned it down, possibly on another of their
/// devices, which is still ringing.
export type CallEndReason = 'cancelled' | 'timeout' | 'declined';

/// What an appointment push carries.
///
/// The booking confirmation and the four reminders are the same shape — only
/// the copy and the timing differ — so they travel as one message type and the
/// app draws them the same way.
export interface AppointmentPush {
  consultationId: string;

  /// `booking_confirmed`, `consultation_reminder` or `consultation_starting`.
  kind: string;

  title: string;
  body: string;

  /// When the consultation starts, ISO-8601. The app counts down to it.
  startsAt?: string | null;

  /// The notification row this was sent from, so tapping it can mark it read
  /// rather than leaving an unread badge for something already seen.
  notificationId?: string | null;
}

/// The `aps` block that rings an iPhone.
///
/// Android wakes the app's code with a data message and the app draws a
/// full-screen call. iOS will not: a silent background push is throttled, and
/// never delivered at all to an app the user has swiped away — which is most
/// doctors' phones most of the day. So iOS gets an alert the system draws
/// itself, time-sensitive so it gets through a Focus mode. Tapping it opens the
/// app, whose incoming-consultation poll shows the call with Accept on it.
export function iosCallAps(call: CallPush): Aps {
  const mode = call.mode === 'audio' ? 'Audio' : 'Video';
  return {
    alert: {
      title: call.callerName,
      body: call.concern?.trim()
        ? `${mode} consultation · ${call.concern.trim()}`
        : `${mode} consultation · tap to answer`,
    },
    sound: 'default',
    'interruption-level': 'time-sensitive',
  };
}

/// What replaces the iPhone's call alert once the ring is over, so the tray
/// does not keep offering a call that can no longer be answered. Passive and
/// silent: it lands in the tray without lighting the screen.
export function iosCallEndedAps(reason: CallEndReason): Aps {
  const body =
    reason === 'declined'
      ? 'Consultation request declined.'
      : 'Missed consultation request — the patient is no longer waiting.';
  return {
    alert: { title: 'Consultation request ended', body },
    'interruption-level': 'passive',
    'content-available': 1,
  };
}

/// What a reviewer decided about a doctor's registration.
export type RegistrationDecision = 'approved' | 'rejected' | 'changes_requested';

/// The tray copy for each decision. A reviewer's reason is appended, trimmed
/// to what a notification can show without being cut mid-word by the system.
export function registrationCopy(
  decision: RegistrationDecision,
  reason?: string | null,
): { title: string; body: string } {
  const note = reason?.trim() ?? '';
  const shortNote = note.length > 140 ? `${note.slice(0, 137).trimEnd()}…` : note;

  switch (decision) {
    case 'approved':
      return {
        title: 'Registration approved',
        body:
          'Your doctor profile has been verified. Open the app to set your ' +
          'availability and start taking consultations.',
      };
    case 'rejected':
      return {
        title: 'Registration not approved',
        body: shortNote
          ? `Your doctor registration was not approved. Reason: ${shortNote}`
          : 'Your doctor registration was not approved. Open the app for details.',
      };
    case 'changes_requested':
      return {
        title: 'Changes needed on your registration',
        body: shortNote
          ? `Please update your registration and resubmit. Reviewer's note: ${shortNote}`
          : 'Please update your registration and resubmit. Open the app for details.',
      };
  }
}

/// Sends push notifications through Firebase Cloud Messaging.
///
/// **Optional by design.** Without credentials this logs and returns; the app
/// keeps working exactly as it did, because in-app polling is what has always
/// driven the ringing screen and push is an addition to it rather than a
/// replacement. A deployment with no Firebase key must not be a deployment
/// where consultations stop working.
///
/// The credential is read from the environment and never from the repository:
///
///  * `FIREBASE_SERVICE_ACCOUNT` — the service-account JSON itself, or a path
///    to it. It signs as the whole Firebase project, so it belongs in
///    `/srv/consultation/api/.env` and nowhere a client can reach.
@Injectable()
export class PushService implements OnModuleInit {
  private readonly logger = new Logger(PushService.name);

  constructor(
    @InjectModel(DeviceToken.name)
    private readonly devices: Model<DeviceTokenDoc>,
  ) {}

  private app: App | null = null;
  private initialised = false;

  /// Reads the credential at boot rather than on the first call.
  ///
  /// Lazily it would work just as well, right up until a mistyped key — and
  /// then the first person to find out would be a doctor whose phone did not
  /// ring. This puts the answer in the startup log, where a deploy can be
  /// checked against it.
  onModuleInit(): void {
    this.firebase();
  }

  /// True once Firebase is configured and usable.
  get isConfigured(): boolean {
    return this.firebase() !== null;
  }

  /// Remembers a device so its owner can be rung on it.
  ///
  /// Upserts on the token: the same handset re-registering on every launch must
  /// not accumulate rows, and a token that has moved to a different account has
  /// to follow the account rather than keep ringing for the old one.
  async register(
    userId: Types.ObjectId,
    token: string,
    platform?: string,
    appBuild?: number,
  ): Promise<void> {
    await this.devices
      .findOneAndUpdate(
        { token },
        {
          token,
          userId,
          platform: platform ?? 'android',
          lastSeenAt: new Date(),
          ...(appBuild ? { appBuild } : {}),
        },
        { upsert: true, new: true },
      )
      .exec();
  }

  /// Forgets a device. Called on sign-out, so the next person to use the
  /// handset is not rung for the last person's consultations.
  async forget(token: string): Promise<void> {
    await this.devices.deleteOne({ token }).exec();
  }

  /// Rings every device this user has.
  ///
  /// Never throws. A push that could not be sent must not fail the consultation
  /// that triggered it — the call is already ringing in-app, and the patient is
  /// waiting on a doctor rather than on a notification.
  async sendCall(userId: Types.ObjectId, call: CallPush): Promise<void> {
    const firebase = this.firebase();
    if (!firebase) return;

    const tokens = await this.tokensFor(userId);
    if (tokens.length === 0) {
      this.logger.log(`no devices registered for user ${String(userId)}`);
      return;
    }

    try {
      const response = await getMessaging(firebase).sendEachForMulticast({
        tokens,
        // **Data only, deliberately.** A `notification` payload is drawn by the
        // system and never wakes a killed app's code, so the handset would show
        // a silent tray line instead of ringing. Data-only hands every message
        // to the app's background handler, which is what can put a full-screen
        // call on the lock screen.
        data: {
          type: 'incoming_call',
          consultationId: call.consultationId,
          channelId: call.channelId,
          mode: call.mode,
          callerName: call.callerName,
          concern: call.concern ?? '',
          ringSeconds: String(call.ringSeconds),
        },
        android: {
          // Wakes the device out of Doze. A normal-priority message can be held
          // for minutes, which for a ringing phone is the same as not arriving.
          priority: 'high',
          ttl: call.ringSeconds * 1000,
        },
        // Only APNs tokens read this block. See [iosCallAps].
        apns: {
          headers: {
            'apns-priority': '10',
            'apns-push-type': 'alert',
            'apns-expiration': String(
              Math.floor(Date.now() / 1000) + call.ringSeconds,
            ),
            // So the call-ended push replaces this alert rather than adding one.
            'apns-collapse-id': `call-${call.consultationId}`,
          },
          payload: { aps: iosCallAps(call) },
        },
      });

      await this.pruneDeadTokens(tokens, response);

      this.logger.log(
        `call push for consultation ${call.consultationId}: ` +
          `${response.successCount} sent, ${response.failureCount} failed`,
      );
    } catch (error) {
      this.logger.warn(
        `call push for consultation ${call.consultationId} failed: ${String(error)}`,
      );
    }
  }

  /// Tells someone about an appointment: booked, or about to start.
  ///
  /// **Notification *and* data, unlike `sendCall`.** A call is data-only on
  /// purpose — it has to wake the app's code so it can draw a full-screen ring
  /// over the lock screen, and a `notification` block would be drawn by the
  /// system instead and never reach that code. A reminder has the opposite
  /// requirement: it must appear in the tray of a phone whose app has been
  /// force-quit, which is exactly the case a data-only message does not survive
  /// on iOS and Android both throttle. The system drawing it is the point.
  ///
  /// The data half rides along so a tap can open the right consultation, and so
  /// the app can draw its own notification when the message lands while it is
  /// in the foreground — where the system deliberately draws nothing.
  ///
  /// Never throws. A reminder that could not be sent must not fail the booking
  /// or the sweep that triggered it.
  async sendAppointment(
    userId: Types.ObjectId,
    push: AppointmentPush,
  ): Promise<boolean> {
    const firebase = this.firebase();
    if (!firebase) return false;

    const tokens = await this.tokensFor(userId);
    if (tokens.length === 0) {
      this.logger.log(`no devices registered for user ${String(userId)}`);
      return false;
    }

    try {
      const response = await getMessaging(firebase).sendEachForMulticast({
        tokens,
        notification: { title: push.title, body: push.body },
        data: {
          type: 'appointment',
          kind: push.kind,
          consultationId: push.consultationId,
          title: push.title,
          body: push.body,
          startsAt: push.startsAt ?? '',
          notificationId: push.notificationId ?? '',
        },
        android: {
          // High, not normal. Doze can hold a normal-priority message for the
          // best part of an hour, and a "starting in two minutes" that arrives
          // at ten past is worse than useless.
          priority: 'high',
          notification: {
            // Its own channel, created by the app. Appointments must not land
            // on the call channel: that one rings, vibrates in a call pattern
            // and cannot be swiped away, which is not what a reminder is.
            channelId: 'appointments',
            sound: 'default',
            // The monochrome brand mark and the teal Android tints it with.
            // The app's manifest names the same two as its defaults, so this
            // is belt and braces — but an explicit icon is what stops a build
            // whose manifest meta-data got dropped from silently showing a
            // white square in the status bar instead of the logo.
            icon: 'ic_stat_notification',
            color: '#1B7B80',
            // Collapses the four reminders for one appointment into one line
            // in the tray rather than stacking them up through the morning.
            tag: `appointment-${push.consultationId}`,
          },
        },
        apns: {
          headers: {
            'apns-priority': '10',
            'apns-push-type': 'alert',
            'apns-collapse-id': `appointment-${push.consultationId}`,
          },
          payload: {
            aps: {
              sound: 'default',
              // Time-sensitive pierces Focus and scheduled summary. An
              // appointment in two minutes is the example Apple gives for it.
              'interruption-level': 'time-sensitive',
            },
          },
        },
      });

      await this.pruneDeadTokens(tokens, response);

      this.logger.log(
        `${push.kind} push for consultation ${push.consultationId}: ` +
          `${response.successCount} sent, ${response.failureCount} failed`,
      );

      return response.successCount > 0;
    } catch (error) {
      this.logger.warn(
        `${push.kind} push for consultation ${push.consultationId} failed: ` +
          String(error),
      );
      return false;
    }
  }

  /// Tells a doctor a reviewer has decided their registration.
  ///
  /// Notification *and* data, like [sendAppointment] and for the same reason:
  /// the doctor has usually closed the app to wait, and only a system-drawn
  /// notification reaches a killed app. Tapping it opens the app, whose launch
  /// gate re-reads the application and shows them the outcome.
  ///
  /// [reason] is the reviewer's note on a rejection or a request for changes,
  /// put in the body so the doctor knows what to fix before opening the app.
  ///
  /// Never throws. A decision that went through must not be reported as
  /// failed because the doctor's phone could not be told.
  async sendRegistrationDecision(
    userId: Types.ObjectId,
    decision: RegistrationDecision,
    reason?: string | null,
  ): Promise<void> {
    const firebase = this.firebase();
    if (!firebase) return;

    const tokens = await this.tokensFor(userId);
    if (tokens.length === 0) {
      this.logger.log(`no devices registered for user ${String(userId)}`);
      return;
    }

    const { title, body } = registrationCopy(decision, reason);
    const type = `registration_${decision}`;

    try {
      const response = await getMessaging(firebase).sendEachForMulticast({
        tokens,
        notification: { title, body },
        data: { type, title, body },
        android: {
          priority: 'high',
          notification: {
            // Its own channel, created by the app, so a doctor who mutes
            // reminders still hears about their account.
            channelId: 'account',
            sound: 'default',
            icon: 'ic_stat_notification',
            color: '#1B7B80',
            // One line in the tray per application: a later decision
            // replaces an earlier one rather than stacking under it.
            tag: 'registration',
          },
        },
        apns: {
          headers: { 'apns-priority': '10', 'apns-push-type': 'alert' },
          payload: { aps: { sound: 'default' } },
        },
      });

      await this.pruneDeadTokens(tokens, response);

      this.logger.log(
        `${type} push for user ${String(userId)}: ` +
          `${response.successCount} sent, ${response.failureCount} failed`,
      );
    } catch (error) {
      this.logger.warn(
        `${type} push for user ${String(userId)} failed: ${String(error)}`,
      );
    }
  }

  /// Tells every device that a new version of the app is on Play.
  ///
  /// Every registered device, patient and doctor alike, except those that
  /// already registered from this build or a later one. Notification *and*
  /// data, so it shows on a phone whose app is closed — which is most of the
  /// phones worth telling — and a tap can open the update straight away.
  ///
  /// In batches of 500, FCM's limit for one multicast. Returns how many
  /// devices it reached. Never throws: a failed batch is logged and the rest
  /// still go out.
  async sendAppUpdate(release: {
    versionCode: number;
    versionName: string;
  }): Promise<number> {
    const firebase = this.firebase();
    if (!firebase) return 0;

    const title = 'New version available';
    const body =
      `Version ${release.versionName} of the app is now on Google Play. ` +
      'Tap to update.';

    const cursor = this.devices
      .find({
        // The copy says Google Play, and the build number is Play's. An
        // iPhone gets its updates from the App Store, on Apple's schedule.
        platform: { $ne: 'ios' },
        $or: [
          { appBuild: null },
          { appBuild: { $exists: false } },
          { appBuild: { $lt: release.versionCode } },
        ],
      })
      .select('token')
      .lean()
      .cursor();

    let sent = 0;
    let batch: string[] = [];

    const flush = async () => {
      if (batch.length === 0) return;
      const tokens = batch;
      batch = [];

      try {
        const response = await getMessaging(firebase).sendEachForMulticast({
          tokens,
          notification: { title, body },
          data: {
            type: 'app_update',
            title,
            body,
            versionName: release.versionName,
            versionCode: String(release.versionCode),
          },
          android: {
            // Normal, not high: an update can wait for the phone to wake.
            // High priority is for things that cannot, and FCM throttles
            // apps that spend it on announcements.
            priority: 'normal',
            notification: {
              channelId: 'updates',
              icon: 'ic_stat_notification',
              color: '#1B7B80',
              tag: 'app-update',
            },
          },
          apns: {
            headers: { 'apns-push-type': 'alert', 'apns-priority': '5' },
            payload: { aps: { sound: 'default' } },
          },
        });

        await this.pruneDeadTokens(tokens, response);
        sent += response.successCount;
      } catch (error) {
        this.logger.warn(`app-update push batch failed: ${String(error)}`);
      }
    };

    for await (const row of cursor) {
      if (row.token) batch.push(row.token);
      if (batch.length === 500) await flush();
    }
    await flush();

    return sent;
  }

  /// Stops a call ringing on every device this user has.
  ///
  /// The other half of [sendCall]. A handset rung while the app was killed
  /// shows a full-screen call that only the app can take down, and the app
  /// is not running to poll — so without this, a patient who hung up after
  /// five seconds leaves the doctor's phone ringing for the whole timeout,
  /// and an Accept that can only fail.
  ///
  /// Data-only and high priority for the same reasons as [sendCall]. Never
  /// throws.
  async sendCallEnded(
    userId: Types.ObjectId,
    consultationId: string,
    reason: CallEndReason,
  ): Promise<void> {
    const firebase = this.firebase();
    if (!firebase) return;

    const tokens = await this.tokensFor(userId);
    if (tokens.length === 0) return;

    try {
      const response = await getMessaging(firebase).sendEachForMulticast({
        tokens,
        data: { type: 'call_ended', consultationId, reason },
        android: { priority: 'high', ttl: 60_000 },
        // Replaces the iPhone's call alert, via the same collapse id.
        apns: {
          headers: {
            'apns-priority': '10',
            'apns-push-type': 'alert',
            'apns-collapse-id': `call-${consultationId}`,
          },
          payload: { aps: iosCallEndedAps(reason) },
        },
      });

      await this.pruneDeadTokens(tokens, response);

      this.logger.log(
        `call-ended push (${reason}) for consultation ${consultationId}: ` +
          `${response.successCount} sent, ${response.failureCount} failed`,
      );
    } catch (error) {
      this.logger.warn(
        `call-ended push for consultation ${consultationId} failed: ` +
          String(error),
      );
    }
  }

  /// Which of these users have at least one device registered.
  ///
  /// What makes a doctor with the app closed reachable at all: no device
  /// means no push, and ringing them would only keep the patient waiting for
  /// a timeout. One query for the whole candidate list.
  async usersWithDevices(userIds: Types.ObjectId[]): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();

    const owners = await this.devices
      .distinct('userId', { userId: { $in: userIds } })
      .exec();

    return new Set(owners.map((owner) => String(owner)));
  }

  private async tokensFor(userId: Types.ObjectId): Promise<string[]> {
    const rows = await this.devices
      .find({ userId })
      .select('token')
      .lean()
      .exec();

    return rows.map((row) => row.token).filter(Boolean);
  }

  /// Deletes tokens Firebase says are dead.
  ///
  /// Uninstalls and reinstalls leave tokens behind, and without this the
  /// collection grows forever and every send wastes a slot on a handset that
  /// cannot receive. Only the two errors that mean *gone* are acted on — a
  /// transient failure is not a reason to stop being able to ring somebody.
  private async pruneDeadTokens(
    tokens: string[],
    response: BatchResponse,
  ): Promise<void> {
    const dead = response.responses
      .map((result, index) => ({ result, token: tokens[index] }))
      .filter(({ result }) => {
        const code = result.error?.code ?? '';
        return (
          code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token'
        );
      })
      .map(({ token }) => token);

    if (dead.length === 0) return;

    await this.devices.deleteMany({ token: { $in: dead } }).exec();
    this.logger.log(`pruned ${dead.length} dead device token(s)`);
  }

  /// The Firebase app, or null when no credential is configured.
  ///
  /// Initialised once and cached — including the null, so a deployment without
  /// a key does not re-read the environment and re-log on every consultation.
  private firebase(): App | null {
    if (this.initialised) return this.app;
    this.initialised = true;

    const credential = this.readCredential();
    if (!credential) {
      this.logger.warn(
        'FIREBASE_SERVICE_ACCOUNT is not set — push notifications are off. ' +
          'Consultations still ring in-app.',
      );
      return null;
    }

    try {
      this.app = initializeApp({
        credential: cert(credential),
      });
      this.logger.log(`push ready for project ${credential.projectId}`);
    } catch (error) {
      this.logger.error(`could not start Firebase: ${String(error)}`);
      this.app = null;
    }

    return this.app;
  }

  /// Accepts the JSON itself or a path to it, because both are reasonable ways
  /// to put a key on a server and getting it wrong is otherwise silent.
  private readCredential(): ServiceAccount | null {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT?.trim();
    if (!raw) return null;

    try {
      const json = raw.startsWith('{')
        ? raw
        : // eslint-disable-next-line @typescript-eslint/no-var-requires
          (require('node:fs') as typeof import('node:fs')).readFileSync(
            raw,
            'utf8',
          );

      const parsed = JSON.parse(json) as {
        project_id: string;
        client_email: string;
        private_key: string;
      };

      return {
        projectId: parsed.project_id,
        clientEmail: parsed.client_email,
        // Escaped newlines survive a trip through an .env file; real ones do
        // not. Both spellings have to work or the key silently fails to parse.
        privateKey: parsed.private_key.replace(/\\n/g, '\n'),
      };
    } catch (error) {
      this.logger.error(
        `FIREBASE_SERVICE_ACCOUNT could not be read: ${String(error)}`,
      );
      return null;
    }
  }
}
