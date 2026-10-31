import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';

import { startOfToday } from '@/consultations/consultations.service';
import { Consultation } from '@/database/schemas/consultation.schema';
import { Doctor } from '@/database/schemas/doctor.schema';

/// The windows the console's period switch offers.
export type EarningsPeriod = 'week' | 'month' | 'year';

export const EARNINGS_PERIODS: readonly EarningsPeriod[] = ['week', 'month', 'year'];

/// One onboarded doctor, as a line on the costing table.
export interface DoctorEarningsRowJson {
  doctorId: string;
  fullName: string;
  specialty: string | null;
  city: string | null;
  phone: string | null;
  /// When the registration was approved. Null on a doctor approved before the
  /// review flow recorded it.
  onboardedAt: string | null;
  /// The doctor's fees as they stand today. For reading next to the totals —
  /// the totals themselves come from the fee snapshotted on each consultation.
  fees: { video: number | null; audio: number | null };
  /// Completed consultations in the period, and what they were billed at.
  consultations: number;
  earnings: number;
  /// Everything since the doctor joined, whatever the period.
  lifetimeConsultations: number;
  lifetimeEarnings: number;
  lastConsultationAt: string | null;
}

export interface DoctorEarningsReportJson {
  period: EarningsPeriod;
  since: string;
  totals: {
    doctors: number;
    /// Doctors with at least one completed consultation in the period.
    activeDoctors: number;
    consultations: number;
    earnings: number;
  };
  doctors: DoctorEarningsRowJson[];
}

interface Tally {
  _id: Types.ObjectId;
  consultations: number;
  earnings: number;
  last: Date | null;
}

/// What each onboarded doctor has done and been billed for.
///
/// The same definition as the doctor's own earnings screen
/// (`DoctorPracticeService.earnings`): completed consultations only, counted by
/// when they ended, at the fee snapshotted when the doctor accepted. Gross —
/// no commission is configured anywhere, so none is deducted here either. If
/// the two screens ever disagree about a doctor's month, one of them is wrong.
@Injectable()
export class DoctorEarningsService {
  constructor(
    @InjectModel(Doctor.name) private readonly doctors: Model<Doctor>,
    @InjectModel(Consultation.name)
    private readonly consultations: Model<Consultation>,
  ) {}

  async report(period: EarningsPeriod): Promise<DoctorEarningsReportJson> {
    const since = startOf(period);

    // Aggregated in the database: counting in JavaScript would mean loading
    // every consultation the platform has ever had to render one table.
    const [inPeriod, lifetime] = await Promise.all([
      this.tally({ endedAt: { $gte: since } }),
      this.tally({}),
    ]);

    // Approved doctors, plus anyone who has billed and has since been taken off
    // approved — their consultations still happened, and dropping them would
    // make the totals quietly shrink.
    const doctors = await this.doctors
      .find({
        $or: [
          { 'verification.status': 'approved' },
          { _id: { $in: lifetime.map((row) => row._id) } },
        ],
      })
      .select('fullName specialty city phone fees verification')
      .lean()
      .exec();

    const periodById = new Map(inPeriod.map((row) => [String(row._id), row]));
    const lifetimeById = new Map(lifetime.map((row) => [String(row._id), row]));

    const rows: DoctorEarningsRowJson[] = doctors.map((doctor) => {
      const id = String(doctor._id);
      const now = periodById.get(id);
      const ever = lifetimeById.get(id);
      const verification = doctor.verification;

      return {
        doctorId: id,
        fullName: doctor.fullName || 'Unnamed doctor',
        specialty: doctor.specialty ?? null,
        city: doctor.city ?? null,
        phone: doctor.phone ?? null,
        onboardedAt:
          verification?.status === 'approved' && verification.reviewedAt
            ? new Date(verification.reviewedAt).toISOString()
            : null,
        fees: {
          video: doctor.fees?.video ?? null,
          audio: doctor.fees?.audio ?? null,
        },
        consultations: now?.consultations ?? 0,
        earnings: now?.earnings ?? 0,
        lifetimeConsultations: ever?.consultations ?? 0,
        lifetimeEarnings: ever?.earnings ?? 0,
        lastConsultationAt: ever?.last ? new Date(ever.last).toISOString() : null,
      };
    });

    // Biggest cost first, then the busiest, then by name so a page of zeroes
    // still has a stable order.
    rows.sort(
      (a, b) =>
        b.earnings - a.earnings ||
        b.consultations - a.consultations ||
        a.fullName.localeCompare(b.fullName),
    );

    return {
      period,
      since: since.toISOString(),
      totals: {
        doctors: rows.length,
        activeDoctors: rows.filter((row) => row.consultations > 0).length,
        consultations: rows.reduce((total, row) => total + row.consultations, 0),
        earnings: rows.reduce((total, row) => total + row.earnings, 0),
      },
      doctors: rows,
    };
  }

  private tally(match: Record<string, unknown>): Promise<Tally[]> {
    return this.consultations
      .aggregate<Tally>([
        { $match: { status: 'completed', doctorId: { $ne: null }, ...match } },
        {
          $group: {
            _id: '$doctorId',
            consultations: { $sum: 1 },
            earnings: { $sum: { $ifNull: ['$fee', 0] } },
            last: { $max: { $ifNull: ['$endedAt', '$requestedAt'] } },
          },
        },
      ])
      .exec();
  }
}

/// Where a period starts, in the server's timezone — the same assumption the
/// doctor's earnings screen makes.
///
/// `week` is the last seven days including today, as it is in the app. `month`
/// and `year` are the calendar month and year to date: a costing figure is
/// read against a billing month, not against a rolling thirty days.
function startOf(period: EarningsPeriod): Date {
  const today = startOfToday();

  switch (period) {
    case 'week':
      return new Date(today.getTime() - 6 * 24 * 60 * 60 * 1000);
    case 'month':
      return new Date(today.getFullYear(), today.getMonth(), 1);
    case 'year':
      return new Date(today.getFullYear(), 0, 1);
  }
}
