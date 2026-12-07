import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export const UPDATE_MODES = ['flexible', 'immediate'] as const;
export type UpdateMode = (typeof UPDATE_MODES)[number];

/// One version of the Android app that reached everybody on Play.
///
/// A row per version code, written the first time the release is seen live —
/// by the Play watcher, or by an administrator announcing it by hand. The
/// unique index on `versionCode` is what makes "tell every user once" hold:
/// two API instances that both notice the release race to insert the same row,
/// and only the one that wins sends the notification.
@Schema({ collection: 'app_releases', timestamps: true })
export class AppRelease {
  @Prop({ type: Number, required: true, unique: true })
  versionCode!: number;

  /// `1.0.17`. What the notification and the update popup show.
  @Prop({ type: String, required: true })
  versionName!: string;

  /// Play's "What's new" text for the release, in English. Empty when none
  /// was written.
  @Prop({ type: String, default: '' })
  releaseNotes!: string;

  /// `play` when the watcher found it, `manual` when an admin announced it,
  /// `seed` for the release that was already live when watching began — that
  /// one is recorded but never announced, or the first deploy would notify
  /// everybody about a version they already have.
  @Prop({ type: String, enum: ['play', 'manual', 'seed'], required: true })
  source!: 'play' | 'manual' | 'seed';

  /// How the app offers this version. `flexible`: a sheet the user can put
  /// off with Later. `immediate`: a full-screen gate that blocks the whole
  /// app until it is updated. Any phone below an immediate release is
  /// blocked, even when Play is offering it a newer, flexible one.
  @Prop({ type: String, enum: UPDATE_MODES, default: 'flexible' })
  updateMode!: UpdateMode;

  /// Set by whichever caller claimed the announcement, before it sends. See
  /// `ReleasesService.announce`.
  @Prop({ type: Date, default: null })
  announcingAt!: Date | null;

  /// When the push went out, and to how many devices. Null for a seed.
  @Prop({ type: Date, default: null })
  announcedAt!: Date | null;

  @Prop({ type: Number, default: 0 })
  recipients!: number;
}

export type AppReleaseDoc = HydratedDocument<AppRelease>;

export const AppReleaseSchema = SchemaFactory.createForClass(AppRelease);
