import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

/// One device a user can be reached on.
///
/// A row per device rather than a field on the user: people have a phone and a
/// tablet, and a doctor who answers on whichever is to hand should be rung on
/// both. Keyed by the FCM token, which is the only identifier the client can
/// actually produce.
@Schema({ collection: 'device_tokens', timestamps: true })
export class DeviceToken extends Document {
  /// The user this device belongs to *now*.
  ///
  /// Re-pointed rather than duplicated when a second account signs in on the
  /// same handset. A token that still named the previous user would ring the
  /// wrong person's phone for the rest of its life — and on a shared clinic
  /// device that is somebody else's patient calling.
  @Prop({ type: Types.ObjectId, required: true, index: true })
  userId!: Types.ObjectId;

  /// The FCM registration token. Unique, because it *is* the device.
  @Prop({ type: String, required: true, unique: true })
  token!: string;

  @Prop({ type: String, enum: ['android', 'ios', 'web'], default: 'android' })
  platform!: string;

  /// When the client last confirmed this token. FCM rotates them, and a token
  /// nothing has refreshed in months is a handset that was wiped or reinstalled.
  @Prop({ type: Date, default: Date.now })
  lastSeenAt!: Date;

  /// The app build this device last registered from — `17` for 1.0.17. Lets
  /// the "new version" push skip phones that already have it. Null for a
  /// device registered by a build that predates the field.
  @Prop({ type: Number, default: null })
  appBuild!: number | null;
}

export type DeviceTokenDoc = DeviceToken;

export const DeviceTokenSchema = SchemaFactory.createForClass(DeviceToken);
