import { Router } from 'express';

export const callRouter = Router();

// In-memory signaling store for WebRTC P2P calls between devices.
const sdpStore = new Map(); // channelId -> { offer: { sender, sdp }, answer: { sender, sdp } }
const iceStore = new Map(); // channelId -> Array<{ sender, candidate }>

// POST /call/sdp
callRouter.post('/sdp', (req, res) => {
  const { channelId, sender, type, sdp } = req.body ?? {};
  if (!channelId || !sender || !type || !sdp) {
    return res.status(400).json({ error: 'Missing required parameters' });
  }

  let channelSdp = sdpStore.get(channelId);
  if (!channelSdp) {
    channelSdp = {};
    sdpStore.set(channelId, channelSdp);
  }

  if (type === 'offer') {
    channelSdp.offer = { sender, sdp };
  } else if (type === 'answer') {
    channelSdp.answer = { sender, sdp };
  }

  res.json({ ok: true });
});

// GET /call/sdp/:channelId?sender=...
callRouter.get('/sdp/:channelId', (req, res) => {
  const { channelId } = req.params;
  const { sender } = req.query;

  const channelSdp = sdpStore.get(channelId);
  if (!channelSdp) {
    return res.json({ offer: null, answer: null });
  }

  // If asking for offer from peer (when sender is callee/doctor)
  // If asking for answer from peer (when sender is caller/patient)
  res.json({
    offer: channelSdp.offer?.sender !== sender ? channelSdp.offer : null,
    answer: channelSdp.answer?.sender !== sender ? channelSdp.answer : null,
  });
});

// POST /call/ice
callRouter.post('/ice', (req, res) => {
  const { channelId, sender, candidate } = req.body ?? {};
  if (!channelId || !sender || !candidate) {
    return res.status(400).json({ error: 'Missing parameters' });
  }

  let candidates = iceStore.get(channelId);
  if (!candidates) {
    candidates = [];
    iceStore.set(channelId, candidates);
  }

  candidates.push({ sender, candidate });
  res.json({ ok: true });
});

// GET /call/ice/:channelId?sender=...
callRouter.get('/ice/:channelId', (req, res) => {
  const { channelId } = req.params;
  const { sender } = req.query;

  const candidates = iceStore.get(channelId) ?? [];
  const peerCandidates = candidates.filter((item) => item.sender !== sender);

  res.json({ candidates: peerCandidates });
});

// DELETE /call/:channelId
callRouter.delete('/:channelId', (req, res) => {
  const { channelId } = req.params;
  sdpStore.delete(channelId);
  iceStore.delete(channelId);
  res.status(204).end();
});
