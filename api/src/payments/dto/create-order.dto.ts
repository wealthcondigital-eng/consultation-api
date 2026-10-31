import { IsIn, IsMongoId, IsOptional } from 'class-validator';

import {
  CONSULTATION_MODES,
  type ConsultationMode,
} from '@/database/schemas/consultation.schema';

/// `POST /payments/order` — what the app asks for before checkout opens.
///
/// **There is no amount here, and that absence is the point.** The app knows
/// what it displayed, but what it displayed is not what it gets to be charged:
/// a build with a patched fee screen would send one rupee, and a server that
/// took the number on trust would create a one-rupee order for an eight-hundred
/// rupee consultation. The service reads the doctor's own fee off their record
/// and adds the configured platform fee, so the only figures that reach
/// Razorpay are ones the platform computed.
///
/// The app still shows a breakdown, and it still has to agree with this one —
/// the order response carries the server's figures back so the screen can
/// reconcile rather than guess.
export class CreateOrderDto {
  /// Who is being paid. Required even for an instant consultation, where no
  /// doctor has answered yet: the patient reached this screen from a named
  /// doctor's profile, and their fee is what is being charged.
  @IsMongoId({ message: 'That doctor is no longer available.' })
  doctorId!: string;

  /// Video and audio are often priced differently, so this decides the fee
  /// rather than merely describing the call.
  @IsIn(CONSULTATION_MODES, {
    message: 'Choose a video or an audio consultation.',
  })
  mode!: ConsultationMode;

  /// The consultation this order is for, when one has already been filed.
  ///
  /// Set for a booked appointment, whose slot is held before payment so that a
  /// slot that has gone costs nothing. Absent for an instant consultation,
  /// which has no row until a doctor answers — the link is made on verify
  /// instead.
  @IsOptional()
  @IsMongoId({ message: 'That appointment could not be found.' })
  consultationId?: string;
}
