import { ConflictException } from '@nestjs/common';
import type { Types } from 'mongoose';

import type { CurrentAppUser } from '@/common/auth/app-jwt.guard';

/// Refuses a consultation between a person and their own doctor profile.
///
/// One account can hold both a patient and a doctor profile, so "the patient"
/// and "the doctor" are no longer guaranteed to be two people. Checked where a
/// named doctor is booked or paid for — before money moves, so nobody pays
/// themselves and is then turned away. Matching excludes the same doctor on
/// its own, in `ConsultationsService.tryMatch`.
export function refuseOwnDoctorProfile(
  user: CurrentAppUser,
  doctor: { userId?: Types.ObjectId | null },
): void {
  if (doctor.userId && doctor.userId.equals(user.objectId)) {
    throw new ConflictException({
      code: 'own_doctor_profile',
      message: "You can't book a consultation with yourself.",
    });
  }
}
