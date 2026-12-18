/// What counts as a consultation fee, in one place.
///
/// A fee is a whole number of rupees from [MIN_FEE] to [MAX_FEE]. **Zero is
/// not a fee.** A zero-rupee consultation would go through a payment flow that
/// has no zero case, and "free" is a platform decision with billing
/// consequences, not something a doctor sets in a text field. The app's
/// `PracticeSetup.minFee` is the same number, so the two agree.
///
/// Every place that reads a doctor's price goes through [feeForMode], so a
/// record holding 0 or a fraction (written before this rule, or by hand) is
/// treated as "no fee set": the doctor is not listed, not rung and not
/// bookable, rather than being sold for the platform fee alone.
export const MIN_FEE = 1;
export const MAX_FEE = 100000;

export function isValidFee(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_FEE &&
    value <= MAX_FEE
  );
}

type Fees = { video?: number | null; audio?: number | null } | null | undefined;

/// The price of a consultation in [mode], or null when the doctor has none.
///
/// Audio falls back to the video fee — a doctor who set one price meant it for
/// both — matching `Doctor.feeFor` in the app.
export function feeForMode(fees: Fees, mode: 'video' | 'audio'): number | null {
  const video = isValidFee(fees?.video) ? fees!.video! : null;
  const audio = isValidFee(fees?.audio) ? fees!.audio! : null;

  return mode === 'audio' ? (audio ?? video) : video;
}

/// A Mongo filter for doctors who can be booked in [mode] — the query-side
/// twin of [feeForMode]. With no mode, a doctor with either fee qualifies.
export function hasFeeFilter(mode?: 'video' | 'audio'): Record<string, unknown> {
  const valid = { $gte: MIN_FEE, $lte: MAX_FEE };

  if (mode === 'video') return { 'fees.video': valid };

  return { $or: [{ 'fees.video': valid }, { 'fees.audio': valid }] };
}
