import { IsMongoId, IsOptional, IsString, Matches } from 'class-validator';

/// `POST /payments/verify` — the three values Razorpay's checkout hands back.
///
/// The app cannot check these itself and does not try. Verifying the signature
/// needs the key secret, and a secret compiled into an APK is a secret anybody
/// can read out of the APK — at which point they can forge a signature and the
/// check proves nothing. So the app carries all three here unexamined, and this
/// service is where the answer starts meaning something.
export class VerifyPaymentDto {
  @Matches(/^order_[A-Za-z0-9]+$/, {
    message: 'That payment could not be confirmed.',
  })
  razorpayOrderId!: string;

  @Matches(/^pay_[A-Za-z0-9]+$/, {
    message: 'That payment could not be confirmed.',
  })
  razorpayPaymentId!: string;

  /// The HMAC itself: 64 hex characters of SHA-256.
  @IsString()
  @Matches(/^[a-f0-9]{64}$/, {
    message: 'That payment could not be confirmed.',
  })
  razorpaySignature!: string;

  /// The consultation to mark paid, when the app knows it by now.
  ///
  /// An instant consultation is filed only after the money is in, so the app
  /// sends this on the booking flow and omits it on the instant one. The order
  /// already carries the link for bookings; this covers the case where the
  /// consultation was created between the order and the payment.
  @IsOptional()
  @IsMongoId()
  consultationId?: string;
}
