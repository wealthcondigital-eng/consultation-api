/// Whether bookings have to be paid for before they count.
///
/// **On unless `PAYMENTS_ENABLED` says `false`** (or `0` / `off` / `no`). An
/// unset or misspelt variable means payments are on, because that is the
/// failure that costs nothing: the worst it does is ask for a payment. The
/// other default confirmed and announced every booking for free the moment
/// its slot was held, while the app still opened Razorpay for it.
export function paymentsEnabledFromEnv(
  value: string | undefined = process.env.PAYMENTS_ENABLED,
): boolean {
  const flag = value?.trim().toLowerCase();
  return !(flag === 'false' || flag === '0' || flag === 'off' || flag === 'no');
}
