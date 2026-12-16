'use strict';

/**
 * Signaling smoke test (no WebRTC needed).
 *
 * Simulates two peers joining the same room and exchanges a fake offer / answer /
 * candidate round-trip through the signaling API, asserting that every message is
 * delivered to the right peer and that the `since` cursor can replay messages.
 *
 * Usage:
 *   node scripts/signal-test.js [base-url]
 *   node scripts/signal-test.js http://127.0.0.1:8000
 */

const baseUrl = (process.argv[2] || process.env.SIGNAL_BASE_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
const room = 'test-' + Math.random().toString(36).slice(2, 8);

/** peerId -> last consumed room sequence number */
const cursors = {};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function api(path, body) {
  const res = await fetch(baseUrl + path, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

async function poll(peerId, wait, cursorOverride) {
  const since = typeof cursorOverride === 'number' ? cursorOverride : (cursors[peerId] || 0);
  const res = await fetch(
    baseUrl + '/api/poll?room=' + encodeURIComponent(room) +
    '&peer=' + encodeURIComponent(peerId) + '&since=' + since + '&wait=' + wait
  );
  const data = await res.json();
  if (data.ok && typeof data.seq === 'number') cursors[peerId] = data.seq;
  return data;
}

function assert(condition, message) {
  if (!condition) {
    console.error('FAIL: ' + message);
    process.exit(1);
  }
  console.log('  ok - ' + message);
}

async function main() {
  console.log('signaling test against ' + baseUrl + ' (room ' + room + ')');

  const health = await api('/healthz');
  assert(health.status === 200 && health.data.ok, 'GET /healthz responds ok');

  const a = await api('/api/join', { room });
  assert(a.data.ok && a.data.role === 'offerer', 'first peer joins as offerer');
  cursors[a.data.peerId] = a.data.seq;

  const aPoll = poll(a.data.peerId, 5000);
  await sleep(50);

  const b = await api('/api/join', { room });
  assert(b.data.ok && b.data.role === 'answerer', 'second peer joins as answerer');
  assert((b.data.peers || []).includes(a.data.peerId), 'answerer sees the existing peer');
  cursors[b.data.peerId] = b.data.seq;

  const joined = await aPoll;
  assert(joined.messages.some((m) => m.type === 'peer-joined'), 'offerer is notified about the new peer');

  const offerSdp = { sdp: { type: 'offer', sdp: 'v=0 fake-offer' } };
  const offerSent = await api('/api/signal', { room, from: a.data.peerId, to: b.data.peerId, type: 'offer', data: offerSdp });
  assert(offerSent.data.ok && offerSent.data.broadcast === false, 'offer is accepted as a direct message');

  const offer = await poll(b.data.peerId, 5000);
  assert(offer.messages.length === 1 && offer.messages[0].type === 'offer', 'offer is delivered to answerer');
  assert(offer.messages[0].from === a.data.peerId, 'offer keeps sender identity');

  const replayed = await poll(b.data.peerId, 0, offerSent.data.seq - 1);
  assert(replayed.messages.length === 1 && replayed.messages[0].seq === offerSent.data.seq,
    'since cursor replays a message instead of losing it');
  cursors[b.data.peerId] = replayed.seq;

  const aPoll2 = poll(a.data.peerId, 5000);
  await api('/api/signal', {
    room,
    from: b.data.peerId,
    to: a.data.peerId,
    type: 'answer',
    data: { sdp: { type: 'answer', sdp: 'v=0 fake-answer' } },
  });
  const answer = await aPoll2;
  assert(answer.messages.length === 1 && answer.messages[0].type === 'answer', 'answer is delivered back to offerer');

  const bPoll2 = poll(b.data.peerId, 5000);
  await api('/api/signal', {
    room,
    from: a.data.peerId,
    type: 'candidate',
    data: { candidate: 'candidate:1 1 udp 2113937151 192.168.1.10 51518 typ host' },
  });
  const candidate = await bPoll2;
  assert(candidate.messages.some((m) => m.type === 'candidate'), 'ice candidate is broadcast to the other peer');

  const selfPoll = await poll(a.data.peerId, 0);
  assert(selfPoll.messages.length === 0, 'a peer never receives its own broadcast back');

  const bPoll3 = poll(b.data.peerId, 5000);
  const resetSent = await api('/api/signal', { room, from: a.data.peerId, type: 'reset', data: null });
  assert(resetSent.data.ok, 'reset signal is accepted');
  const resetSeen = await bPoll3;
  assert(resetSeen.messages.some((m) => m.type === 'reset'), 'reset signal reaches the other peer');

  const badType = await api('/api/signal', { room, from: a.data.peerId, type: 'bogus', data: null });
  assert(badType.status === 400 && badType.data.error.code === 'INVALID_TYPE', 'unsupported signal type is rejected');

  const bPoll4 = poll(b.data.peerId, 5000);
  await api('/api/signal', { room, from: a.data.peerId, type: 'relay', data: { kind: 'chat', text: 'hi over relay' } });
  const relayed = await bPoll4;
  assert(relayed.messages.some((m) => m.type === 'relay' && m.data.text === 'hi over relay'),
    'relay payload is forwarded to the other peer');

  const third = await api('/api/join', { room });
  assert(third.status === 409 && third.data.error.code === 'ROOM_FULL', 'a third peer is rejected with ROOM_FULL');

  const left = await api('/api/leave', { room, from: a.data.peerId });
  assert(left.data.ok, 'peer leaves the room');
  const bAfterLeave = await poll(b.data.peerId, 0);
  assert(bAfterLeave.messages.some((m) => m.type === 'bye'), 'remaining peer receives bye on leave');

  const gone = await poll(a.data.peerId, 0);
  assert(gone.ok === false, 'left peer session is no longer valid');

  await api('/api/leave', { room, from: b.data.peerId });
  const afterCleanup = await api('/api/join', { room });
  assert(afterCleanup.data.ok, 'room is immediately reusable once every peer left');
  await api('/api/leave', { room, from: afterCleanup.data.peerId });

  console.log('PASS: signaling round-trip works');
}

main().catch((err) => {
  console.error('FAIL: ' + (err && err.message ? err.message : err));
  process.exit(1);
});
