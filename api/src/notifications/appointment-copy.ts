/// How far ahead of a consultation each reminder goes out.
///
/// Four, not one, because they are doing different jobs. Half an hour out is
/// "finish what you are doing"; fifteen minutes is "find your reports and
/// somewhere quiet"; five is "stop and go"; two is "the room is open". A single
/// reminder has to pick one of those and gets the other three wrong — too early
/// to act on, or too late to prepare for.
///
/// Must stay in step with `consultationReminderLeads` in the Flutter app
/// (`lib/features/notifications/domain/entities/app_notification.dart`), which
/// is where the same four are declared for the in-app list.
export const REMINDER_LEAD_MINUTES = [30, 15, 5, 2] as const;

/// The timezone every appointment time is written in.
///
/// Hard-coded rather than taken from the server's clock: a deploy whose host is
/// on UTC would otherwise tell a patient in Mumbai their 9 AM appointment is at
/// 3:30 AM. The audience is Indian and the times on the doctor's diary are IST,
/// so the copy is IST — and the app is handed the raw ISO instant alongside it
/// so anything it renders itself is in the phone's own zone.
const TIMEZONE = 'Asia/Kolkata';

/// `Mon, 22 Sep at 9:00 am` — how an appointment time reads in a sentence.
export function whenLabel(at: Date): string {
  const parts = new Intl.DateTimeFormat('en-IN', {
    timeZone: TIMEZONE,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(at);

  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';

  return (
    `${get('weekday')}, ${get('day')} ${get('month')} at ` +
    `${get('hour')}:${get('minute')} ${get('dayPeriod').toLowerCase()}`
  );
}

export interface Copy {
  title: string;
  body: string;
}

/// The confirmation, worded for whoever is reading it.
///
/// The same appointment is "you booked this" to a patient and "somebody booked
/// you" to a doctor. Telling a doctor to keep their reports to hand is handing
/// them the patient's instructions, which is how a notification stops being
/// read at all.
export function bookingCopy(
  isDoctor: boolean,
  counterpartName: string,
  at: Date,
): Copy {
  const when = whenLabel(at);

  return isDoctor
    ? {
        title: 'New appointment booked',
        body:
          `${counterpartName} booked you for ${when}. ` +
          'It is on your appointments list.',
      }
    : {
        title: 'Consultation booked',
        body:
          `${counterpartName} · ${when}. ` +
          'You will get a reminder shortly before it starts.',
      };
}

/// One reminder, worded for how close the consultation is.
///
/// The distance is the message. "Starts soon" four times over is noise people
/// learn to swipe away; naming what to do with the time left is what makes the
/// fourth one still worth reading.
export function reminderCopy(
  isDoctor: boolean,
  counterpartName: string,
  minutes: number,
): Copy {
  const advice =
    minutes >= 30
      ? isDoctor
        ? 'Their notes and history are on the consultation.'
        : 'Finish what you are on and keep your reports nearby.'
      : minutes >= 15
        ? isDoctor
          ? 'A good moment to read their concern before you join.'
          : 'Find somewhere quiet and keep any reports, prescriptions or test results to hand.'
        : minutes >= 5
          ? 'Time to head to the call.'
          : 'You can join now.';

  return {
    title:
      minutes <= 2
        ? 'Your consultation is starting'
        : `Consultation in ${minutes} minutes`,
    body: `${counterpartName} · ${advice}`,
  };
}
