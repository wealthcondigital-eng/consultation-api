import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'node:crypto';

import type { AppConfiguration } from '@/common/configuration';

/// Which end of the call a message came from. Derived from the bearer token,
/// never sent by the client.
///
/// This is the whole fix for the bug that stopped calls connecting: the old
/// `/call/*` routes took a `sender` string from the app, both sides sent the
/// doctor's id, and each then filtered out the other's offer as its own echo.
/// A party that cannot name itself cannot get this wrong.
export type SignalParty = 'patient' | 'doctor';

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/// One side's contribution to a negotiation.
interface PartyState {
  description: { type: string; sdp: unknown } | null;
  candidates: unknown[];
}

interface Channel {
  patient: PartyState;
  doctor: PartyState;
  touchedAt: number;
}

/// What the caller has not seen yet.
export interface SignalInbox {
  /// The peer's offer or answer, or null when they have not posted one.
  description: { type: string; sdp: unknown } | null;
  /// The peer's ICE candidates after the cursor the caller sent.
  candidates: unknown[];
  /// Cursor to send next time. Incremental rather than re-sending every
  /// candidate on every poll — a call gathers dozens, and a poll every second
  /// would otherwise re-download all of them for the whole call.
  nextCandidate: number;
}

/// WebRTC signalling for a consultation: the SDP exchange and the ICE trickle.
///
/// In memory, and deliberately. Signalling state lives for the twenty seconds
/// either side of a call connecting and is worthless afterwards, so writing it
/// to Mongo would buy durability nobody wants and cost a round trip on the
/// latency-sensitive part of the flow.
///
/// The consequence is written down rather than hidden: **this service must run
/// as a single process.** Two workers would each hold half of a negotiation and
/// no call would connect. `pm2` runs the API in fork mode with one instance for
/// exactly this reason (see DEPLOYMENT.md), and the day it needs to scale, this
/// moves to Redis rather than to a second copy in each worker.
@Injectable()
export class SignallingService {
  private readonly logger = new Logger(SignallingService.name);

  /// How long an idle channel is kept. Long enough to cover a slow reconnect,
  /// short enough that a day of calls does not accumulate in memory.
  static readonly channelTtlMs = 30 * 60 * 1000;

  /// A cap on stored candidates per party. A normal negotiation gathers a
  /// handful; a client stuck in a loop should not be able to grow this without
  /// bound.
  static readonly maxCandidates = 100;

  private readonly channels = new Map<string, Channel>();

  constructor(
    private readonly config: ConfigService<AppConfiguration, true>,
  ) {}

  /// The ICE servers a call should be configured with.
  ///
  /// Served rather than compiled into the app for two reasons: a TURN
  /// credential in an APK is a public TURN credential, and a relay that has to
  /// be swapped should not need an app release to do it.
  ///
  /// **STUN alone is not enough for two phones.** Two devices on mobile data are
  /// usually behind carrier-grade NAT, where neither can reach the other
  /// directly however well they describe themselves — the media has to be
  /// relayed. Without a TURN server configured, calls will connect over wifi and
  /// fail on mobile networks, which reads as "the app is flaky" rather than as a
  /// missing piece of infrastructure.
  iceServers(userId: string): IceServer[] {
    const turn = this.config.get('turn', { infer: true });

    const servers: IceServer[] = [
      { urls: turn.stunUrls },
    ];

    if (turn.urls.length === 0) return servers;

    if (turn.secret) {
      // coturn's `use-auth-secret` scheme: the username is an expiry timestamp
      // and the credential is its HMAC. Short-lived, per user, and a leaked one
      // is worthless within the hour — which a static password is not.
      const expiry = Math.floor(Date.now() / 1000) + turn.credentialTtlSeconds;
      const username = `${expiry}:${userId}`;
      const credential = createHmac('sha1', turn.secret)
        .update(username)
        .digest('base64');

      servers.push({ urls: turn.urls, username, credential });
      return servers;
    }

    if (turn.username && turn.credential) {
      servers.push({
        urls: turn.urls,
        username: turn.username,
        credential: turn.credential,
      });
    }

    return servers;
  }

  /// Records this party's offer or answer.
  setDescription(
    channelId: string,
    party: SignalParty,
    description: { type: string; sdp: unknown },
  ): void {
    const channel = this.channelFor(channelId);
    channel[party].description = description;

    this.logger.debug(`${party} posted ${description.type} on ${channelId}`);
  }

  addCandidate(channelId: string, party: SignalParty, candidate: unknown): void {
    const channel = this.channelFor(channelId);
    const candidates = channel[party].candidates;

    if (candidates.length < SignallingService.maxCandidates) {
      candidates.push(candidate);
    }
  }

  /// What the *other* party has posted, from `afterCandidate` onwards.
  inboxFor(
    channelId: string,
    party: SignalParty,
    afterCandidate: number,
  ): SignalInbox {
    const channel = this.channels.get(channelId);

    if (!channel) {
      return { description: null, candidates: [], nextCandidate: 0 };
    }

    channel.touchedAt = Date.now();

    const peer = channel[party === 'patient' ? 'doctor' : 'patient'];
    const from = Math.max(0, Math.min(afterCandidate, peer.candidates.length));

    return {
      description: peer.description,
      candidates: peer.candidates.slice(from),
      nextCandidate: peer.candidates.length,
    };
  }

  /// Drops a finished call's state. Called when a consultation ends, so a
  /// hang-up frees its channel instead of waiting out the TTL.
  clear(channelId: string): void {
    this.channels.delete(channelId);
  }

  private channelFor(channelId: string): Channel {
    this.sweep();

    let channel = this.channels.get(channelId);

    if (!channel) {
      channel = {
        patient: { description: null, candidates: [] },
        doctor: { description: null, candidates: [] },
        touchedAt: Date.now(),
      };
      this.channels.set(channelId, channel);
    }

    channel.touchedAt = Date.now();

    return channel;
  }

  /// Evicts idle channels on write rather than on a timer, so the service holds
  /// no interval of its own and nothing has to be shut down cleanly.
  private sweep(): void {
    const cutoff = Date.now() - SignallingService.channelTtlMs;

    for (const [channelId, channel] of this.channels) {
      if (channel.touchedAt < cutoff) this.channels.delete(channelId);
    }
  }
}
