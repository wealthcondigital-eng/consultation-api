import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

/// Where a doctor's fees are paid.
///
/// Its own collection, **not** embedded in `doctors`, and no route in the admin
/// module reads it. Administrators can read a doctor's profile; approving
/// credentials is no reason to see where someone's money goes, which is the
/// same rule `DoctorReview` follows on the client.
@Schema({ collection: 'doctor_bank_accounts', timestamps: true })
export class DoctorBankAccount {
  @Prop({ type: Types.ObjectId, ref: 'Doctor', required: true, unique: true })
  doctorId!: Types.ObjectId;

  @Prop({ required: true, trim: true })
  bankName!: string;

  @Prop({ required: true, trim: true })
  accountHolderName!: string;

  @Prop({ required: true, trim: true })
  accountNumber!: string;

  // Not `uppercase`: the value is ciphertext (see `data-cipher.ts`), which
  // the service upper-cases before encrypting.
  @Prop({ required: true, trim: true })
  routingCode!: string;

  @Prop({ type: String, default: null, trim: true })
  upiId!: string | null;
}

export type DoctorBankAccountDoc = HydratedDocument<DoctorBankAccount>;
export const DoctorBankAccountSchema = SchemaFactory.createForClass(DoctorBankAccount);
