import { IsBoolean } from 'class-validator';

/// `PATCH /doctors/me/presence` — the dial on the doctor's home screen.
///
/// Its own endpoint rather than a field on the availability save, because the
/// two are different acts: a schedule is the hours a doctor generally works,
/// and this is whether they are at their desk right now. Conflating them means
/// a doctor cannot go offline for lunch without re-sending their whole week.
export class SetPresenceDto {
  @IsBoolean()
  isOnline!: boolean;
}
