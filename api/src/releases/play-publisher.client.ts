import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

/// A release on a Play track, as much of it as the watcher needs.
export interface PlayRelease {
  versionCode: number;
  versionName: string;
  releaseNotes: string;
}

interface ServiceAccount {
  client_email: string;
  private_key: string;
}

const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3';

/// Reads the production track from the Google Play Developer API.
///
/// Hand-rolled rather than `googleapis`: one read every half hour does not
/// earn a dependency of that size on a server deployed from a tarball, and the
/// whole exchange is a signed JWT, a token, and three requests.
///
/// **What it needs, once, outside the code:**
///  1. "Google Play Android Developer API" enabled in the Google Cloud project
///     the service account belongs to.
///  2. That service account's email invited in Play Console → Users and
///     permissions, with access to this app.
///
/// The account is `PLAY_SERVICE_ACCOUNT` when set (JSON or a path), else the
/// Firebase one already on the server — the same Google project, so inviting
/// its email in Play Console is all it takes.
export class PlayPublisherClient {
  constructor(
    private readonly packageName: string,
    private readonly credential: string,
  ) {}

  private token: { value: string; expiresAt: number } | null = null;

  /// The newest release that is live for everyone on production, or null when
  /// there is none yet. A staged rollout (`inProgress`) does not count: Play
  /// only offers the update to that fraction of phones, so telling everybody
  /// would send most of them to an update they cannot get.
  async latestCompleted(): Promise<PlayRelease | null> {
    const token = await this.accessToken();
    const auth = { authorization: `Bearer ${token}` };
    const base = `${API}/applications/${encodeURIComponent(this.packageName)}`;

    // Reading a track goes through an edit. It is never committed, and is
    // deleted straight after, so nothing on the Play listing changes.
    const edit = await this.json<{ id: string }>(`${base}/edits`, {
      method: 'POST',
      headers: auth,
    });

    try {
      const track = await this.json<{
        releases?: Array<{
          status?: string;
          name?: string;
          versionCodes?: string[];
          releaseNotes?: Array<{ language?: string; text?: string }>;
        }>;
      }>(`${base}/edits/${edit.id}/tracks/production`, { headers: auth });

      let best: PlayRelease | null = null;

      for (const release of track.releases ?? []) {
        if (release.status !== 'completed') continue;

        const code = Math.max(
          ...(release.versionCodes ?? []).map((value) => Number(value) || 0),
        );
        if (!Number.isFinite(code) || code <= 0) continue;
        if (best && best.versionCode >= code) continue;

        best = {
          versionCode: code,
          versionName: versionNameOf(release.name, code),
          releaseNotes: englishNotes(release.releaseNotes),
        };
      }

      return best;
    } finally {
      await fetch(`${base}/edits/${edit.id}`, {
        method: 'DELETE',
        headers: auth,
      }).catch(() => undefined);
    }
  }

  /// An OAuth token for the service account, cached until a minute before it
  /// runs out.
  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) {
      return this.token.value;
    }

    const account = readAccount(this.credential);
    const now = Math.floor(Date.now() / 1000);

    const encode = (value: object) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');

    const unsigned =
      encode({ alg: 'RS256', typ: 'JWT' }) +
      '.' +
      encode({
        iss: account.client_email,
        scope: SCOPE,
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600,
      });

    const signature = createSign('RSA-SHA256')
      .update(unsigned)
      .sign(account.private_key.replace(/\\n/g, '\n'), 'base64url');

    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${signature}`,
    });

    const answer = await this.json<{ access_token: string; expires_in: number }>(
      'https://oauth2.googleapis.com/token',
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      },
    );

    this.token = {
      value: answer.access_token,
      expiresAt: Date.now() + answer.expires_in * 1000,
    };

    return answer.access_token;
  }

  private async json<T>(url: string, init: RequestInit): Promise<T> {
    const response = await fetch(url, init);
    const text = await response.text();

    if (!response.ok) {
      // Google's error bodies name the missing permission or disabled API,
      // which is the one thing whoever reads the log needs to fix it.
      throw new Error(`${response.status} from ${new URL(url).pathname}: ${text.slice(0, 300)}`);
    }

    return JSON.parse(text) as T;
  }
}

/// The credential as JSON, whether the variable holds the JSON or a path.
function readAccount(credential: string): ServiceAccount {
  const raw = credential.trim().startsWith('{')
    ? credential
    : readFileSync(credential.trim(), 'utf8');

  return JSON.parse(raw) as ServiceAccount;
}

/// Play names a release after its version by default — `17 (1.0.17)` — and
/// the part in brackets is the version name people recognise. A custom name
/// is used as it is.
function versionNameOf(name: string | undefined, code: number): string {
  const inBrackets = /\(([^)]+)\)/.exec(name ?? '')?.[1]?.trim();
  if (inBrackets) return inBrackets;

  const trimmed = name?.trim();
  return trimmed || `build ${code}`;
}

function englishNotes(
  notes: Array<{ language?: string; text?: string }> | undefined,
): string {
  const list = notes ?? [];
  const english =
    list.find((note) => note.language === 'en-IN') ??
    list.find((note) => note.language === 'en-US') ??
    list.find((note) => note.language?.startsWith('en')) ??
    list[0];

  return english?.text?.trim() ?? '';
}
