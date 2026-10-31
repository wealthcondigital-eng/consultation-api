import { IsIn, IsObject, IsOptional, IsString } from 'class-validator';

/// `POST /consultations/:id/signal` — one step of the WebRTC handshake.
///
/// Note what is **not** here: who sent it. The party is read from the bearer
/// token, so neither side can claim to be the other or accidentally claim to be
/// itself twice. The old `/call/*` routes took a `sender` field, both apps put
/// the doctor's id in it, and each then discarded the other's offer as its own
/// echo — a call could only connect by accident.
export class PostSignalDto {
  @IsIn(['offer', 'answer', 'candidate'])
  kind!: 'offer' | 'answer' | 'candidate';

  /// The session description, for `offer` and `answer`. Passed through
  /// untouched: it is WebRTC's format, not ours, and re-encoding it here would
  /// only be a chance to corrupt it.
  @IsOptional()
  @IsObject()
  sdp?: Record<string, unknown>;

  /// The `RTCIceCandidate` map, for `candidate`.
  @IsOptional()
  @IsObject()
  candidate?: Record<string, unknown>;

  /// Present on offer/answer so the peer can set the right description type.
  @IsOptional()
  @IsString()
  type?: string;
}
