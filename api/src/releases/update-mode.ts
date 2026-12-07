import type { UpdateMode } from '@/database/schemas/app-release.schema';

/// The part of a release row the decision needs.
export interface ReleaseMode {
  versionCode: number;
  updateMode?: UpdateMode | null;
}

/// How a phone on build [current] must treat the update it is offered.
///
/// `immediate` when any release newer than [current] was marked immediate —
/// a phone two versions behind a required release is still required to
/// update, even if the newest release on top of it is only flexible. Without
/// [current] (an older app that does not send it) only the newest release
/// counts.
export function resolveUpdateMode(
  releases: readonly ReleaseMode[],
  current?: number | null,
): UpdateMode {
  if (releases.length === 0) return 'flexible';

  if (current == null || !Number.isFinite(current)) {
    const newest = releases.reduce((a, b) =>
      b.versionCode > a.versionCode ? b : a,
    );
    return newest.updateMode === 'immediate' ? 'immediate' : 'flexible';
  }

  return releases.some(
    (r) => r.versionCode > current && r.updateMode === 'immediate',
  )
    ? 'immediate'
    : 'flexible';
}
