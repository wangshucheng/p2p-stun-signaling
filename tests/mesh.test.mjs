import test from 'node:test';
import assert from 'node:assert/strict';
import {
  planBroadcast,
  PartyMesh,
  candidatePairIsRelay,
  DEFAULT_ICE_REPROBE_MS,
  DEFAULT_RECONNECT_MIN_MS,
  DEFAULT_RECONNECT_MAX_MS,
  DEFAULT_RECONNECT_JITTER,
} from '../public/js/net/mesh.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(5);
  }
  return false;
}

class FakeDC {
  constructor() {
    this.readyState = 'connecting';
    this.sent = [];
    this.onopen = null;
    this.onclose = null;
    this.onmessage = null;
  }

  send(payload) { this.sent.push(payload); }
}

class FakePC {
  static instances = [];
  static statsFn = null;

  constructor(cfg) {
    this.cfg = cfg;
    this.closed = false;
    this.signalingState = 'stable';
    this.remoteDescription = null;
    this.localDescription = null;
    this.ondatachannel = null;
    this.onicecandidate = null;
    this.onconnectionstatechange = null;
    this.dc = null;
    this.restartCalls = 0;
    this.offerCalls = [];
    this.instanceId = FakePC.instances.length + 1;
    FakePC.instances.push(this);
  }

  createDataChannel(name, opts) {
    this.dc = new FakeDC();
    this.dcName = name;
    this.dcOpts = opts;
    return this.dc;
  }

  async createOffer(opts) {
    this.offerCalls.push(opts || null);
    return { type: 'offer', sdp: `offer-${this.instanceId}-${this.offerCalls.length}` };
  }

  async createAnswer() { return { type: 'answer', sdp: `answer-${this.instanceId}` }; }

  async setLocalDescription(desc) {
    this.localDescription = desc;
    this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
  }

  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
    this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
  }

  restartIce() { this.restartCalls += 1; }

  async getStats() { return FakePC.statsFn ? FakePC.statsFn(this) : new Map(); }

  close() {
    this.closed = true;
    this.signalingState = 'closed';
  }
}

function makeStats({ localType = 'host', remoteType = 'srflx', selected = true, nominated = true } = {}) {
  const reports = new Map([
    ['cand-local', { id: 'cand-local', type: 'local-candidate', candidateType: localType }],
    ['cand-remote', { id: 'cand-remote', type: 'remote-candidate', candidateType: remoteType }],
    ['pair-1', {
      id: 'pair-1',
      type: 'candidate-pair',
      localCandidateId: 'cand-local',
      remoteCandidateId: 'cand-remote',
      nominated,
      state: 'succeeded',
    }],
  ]);
  if (selected) reports.set('transport-1', { id: 'transport-1', type: 'transport', selectedCandidatePairId: 'pair-1' });
  return reports;
}

function makeApi(signals) {
  return {
    ice: async () => ({ iceServers: [] }),
    signal: async (payload) => { signals.push(payload); return {}; },
    // Never resolves: start()'s long-poll loop stays idle without spinning timers/CPU.
    poll: async () => new Promise(() => {}),
  };
}

function withFakeRtc(t) {
  const prevRtc = globalThis.RTCPeerConnection;
  const prevStats = FakePC.statsFn;
  FakePC.instances = [];
  FakePC.statsFn = null;
  globalThis.RTCPeerConnection = FakePC;
  t.after(() => {
    globalThis.RTCPeerConnection = prevRtc;
    FakePC.statsFn = prevStats;
  });
}

test('planBroadcast: all DataChannels open → no relay traffic', () => {
  const plan = planBroadcast(['g1', 'g2', 'g3'], () => true);
  assert.deepEqual(plan.dcTargets, ['g1', 'g2', 'g3']);
  assert.deepEqual(plan.relayTargets, []);
  assert.equal(plan.relayBroadcast, false);
});

test('planBroadcast: all targets need relay → ONE server-side broadcast, not N targeted posts', () => {
  const plan = planBroadcast(['g1', 'g2', 'g3'], () => false);
  assert.deepEqual(plan.dcTargets, []);
  assert.deepEqual(plan.relayTargets, []);
  assert.equal(plan.relayBroadcast, true);
});

test('planBroadcast: forceRelay collapses everything into a broadcast too', () => {
  const plan = planBroadcast(['g1', 'g2'], () => true, { forceRelay: true });
  assert.equal(plan.relayBroadcast, true);
  assert.deepEqual(plan.dcTargets, []);
});

test('planBroadcast: mixed links → targeted relay only for the peers without a DataChannel', () => {
  const plan = planBroadcast(['g1', 'g2', 'g3'], (id) => id !== 'g2' && id !== 'g3');
  assert.deepEqual(plan.dcTargets, ['g1']);
  assert.deepEqual(plan.relayTargets, ['g2', 'g3']);
  assert.equal(plan.relayBroadcast, false);
});

test('planBroadcast: single relay-only target uses one targeted relay', () => {
  const plan = planBroadcast(['g1'], () => false);
  // with a single target, broadcast and targeted delivery are the same one POST
  assert.equal(plan.relayBroadcast, true);
  const empty = planBroadcast([], () => true);
  assert.equal(empty.relayBroadcast, false);
  assert.deepEqual(empty.dcTargets, []);
});

test('candidatePairIsRelay detects TURN relay candidates in selected or nominated pairs', () => {
  assert.equal(candidatePairIsRelay(null), false);
  assert.equal(candidatePairIsRelay(new Map()), false);
  assert.equal(candidatePairIsRelay(makeStats({ localType: 'host', remoteType: 'srflx' })), false);
  assert.equal(candidatePairIsRelay(makeStats({ localType: 'relay', remoteType: 'srflx' })), true);
  assert.equal(candidatePairIsRelay(makeStats({ localType: 'srflx', remoteType: 'relay' })), true);
  // No transport.selectedCandidatePairId: fall back to the nominated/succeeded candidate pair.
  assert.equal(candidatePairIsRelay(makeStats({ localType: 'relay', selected: false, nominated: true })), true);
  assert.equal(candidatePairIsRelay(makeStats({ localType: 'host', selected: false, nominated: true })), false);
  // Plain object form is accepted as well.
  const plain = Object.fromEntries(makeStats({ localType: 'relay', remoteType: 'host' }));
  assert.equal(candidatePairIsRelay(plain), true);
});

test('PartyMesh ICE reprobe timer re-offers direct when a guest is stuck on relay fallback', async (t) => {
  withFakeRtc(t);
  const signals = [];
  const mesh = new PartyMesh({
    api: makeApi(signals),
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }, { peerId: 'g1' }],
    iceReprobeMs: 8,
  });
  t.after(() => mesh.stop());
  assert.equal(mesh.iceReprobeMs, 8);
  mesh.start();
  assert.ok(await waitFor(() => signals.length >= 1 && mesh.links.has('host')), 'initial direct offer sent');
  assert.ok(await waitFor(() => mesh.iceReprobeTicks >= 2 && mesh.iceReprobeOffers >= 1), 'reprobe timer fired');
  const offers = signals.filter((s) => s.type === 'offer');
  assert.ok(offers.length >= 2, `expected repeated direct offers, got ${offers.length}`);
  assert.ok(offers.every((s) => s.to === 'host' && s.data && s.data.sdp && s.data.sdp.type === 'offer' && !s.data.iceRestart));
  const stats = mesh.stats();
  assert.equal(stats.forceRelay, false);
  assert.equal(stats.iceReprobeMs, 8);
  assert.equal(stats.open, 0);
  assert.ok(stats.iceReprobeOffers >= 1);
  assert.equal(stats.iceReprobeErrors, 0);
  const ticksBeforeStop = mesh.iceReprobeTicks;
  mesh.stop();
  assert.equal(mesh._reprobeTimer, null);
  await sleep(30);
  assert.equal(mesh.iceReprobeTicks, ticksBeforeStop, 'timer stops firing after stop()');
});

test('PartyMesh ICE reprobe restarts ICE in place for a TURN-backed open link without dropping its DataChannel', async (t) => {
  withFakeRtc(t);
  const signals = [];
  const mesh = new PartyMesh({
    api: makeApi(signals),
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }, { peerId: 'g1' }],
    iceReprobeMs: 20,
  });
  t.after(() => mesh.stop());
  FakePC.statsFn = () => makeStats({ localType: 'relay', remoteType: 'srflx' });
  mesh.start();
  assert.ok(await waitFor(() => mesh.links.has('host') && signals.length >= 1), 'link created');
  const link = mesh.links.get('host');
  link.dc.readyState = 'open';
  link.open = true;
  link.dc.onopen();
  assert.ok(await waitFor(() => mesh.iceReprobeRestarts >= 1), 'relay candidate triggered restart');
  assert.ok(await waitFor(() => signals.some((s) => s.type === 'offer' && s.data && s.data.iceRestart === true)), 'restart offer signalled');
  const restartOffer = signals.find((s) => s.type === 'offer' && s.data && s.data.iceRestart === true);
  assert.equal(restartOffer.to, 'host');
  assert.equal(restartOffer.data.sdp.type, 'offer');
  assert.equal(mesh.links.get('host'), link, 'existing link kept across in-place restart');
  assert.equal(link.open, true);
  assert.equal(link.dc.readyState, 'open');
  assert.ok(link.pc.restartCalls >= 1);
  assert.ok(link.pc.offerCalls.some((opts) => opts && opts.iceRestart === true));
  const restartSignals = signals.filter((s) => s.data && s.data.iceRestart === true).length;
  const stats = mesh.stats();
  assert.equal(stats.iceReprobeErrors, 0);
  assert.equal(stats.iceReprobeOffers, 0);
  assert.equal(stats.relayCandidateLinks, 1);
  // The host answers the restart on the same PC without recreating the link.
  await mesh._onAnswer('host', { sdp: { type: 'answer', sdp: 'restart-answer' }, iceRestart: true });
  assert.equal(link.pc.remoteDescription.sdp, 'restart-answer');
  assert.equal(mesh.links.get('host'), link);
  // Once the selected pair is direct again, further ticks only skip.
  FakePC.statsFn = () => makeStats({ localType: 'host', remoteType: 'srflx' });
  const restartsBeforeDirect = mesh.iceReprobeRestarts;
  const skipsBeforeDirect = mesh.iceReprobeSkips;
  assert.ok(await waitFor(() => mesh.iceReprobeSkips > skipsBeforeDirect), 'direct path tick skipped');
  assert.equal(mesh.iceReprobeRestarts, restartsBeforeDirect);
  assert.equal(mesh.stats().relayCandidateLinks, 0);
  assert.equal(signals.filter((s) => s.data && s.data.iceRestart === true).length, restartSignals);
});

test('PartyMesh host applies an iceRestart offer on the existing link and keeps the normal fresh-offer path otherwise', async (t) => {
  withFakeRtc(t);
  const signals = [];
  const mesh = new PartyMesh({
    api: makeApi(signals),
    peerId: 'host',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }, { peerId: 'g1' }],
    iceReprobeMs: false,
    onEvent: () => {},
  });
  t.after(() => mesh.stop());
  const link = mesh._newLink('g1', {});
  const dc = new FakeDC();
  mesh._bindDc(link, dc);
  dc.readyState = 'open';
  dc.onopen();
  link.pc.remoteDescription = { type: 'offer', sdp: 'initial-offer' };
  const pcCount = FakePC.instances.length;
  await mesh._onOffer('g1', { sdp: { type: 'offer', sdp: 'restart-offer' }, iceRestart: true });
  assert.equal(FakePC.instances.length, pcCount, 'restart reuses the existing RTCPeerConnection');
  assert.equal(mesh.links.get('g1'), link);
  assert.equal(link.dc, dc);
  assert.equal(dc.readyState, 'open');
  assert.equal(link.pc.remoteDescription.sdp, 'restart-offer');
  const restartAnswer = signals.at(-1);
  assert.equal(restartAnswer.type, 'answer');
  assert.equal(restartAnswer.to, 'g1');
  assert.equal(restartAnswer.data.iceRestart, true);
  assert.equal(restartAnswer.data.sdp.type, 'answer');
  // A plain (non-restart) offer still replaces the link as before.
  await mesh._onOffer('g1', { sdp: { type: 'offer', sdp: 'fresh-offer' } });
  assert.notEqual(mesh.links.get('g1'), link);
  assert.equal(FakePC.instances.length, pcCount + 1);
  assert.equal(link.pc.closed, true);
  const freshAnswer = signals.at(-1);
  assert.equal(freshAnswer.type, 'answer');
  assert.equal(freshAnswer.data.iceRestart, undefined);
});

test('PartyMesh ICE reprobe isolates getStats/restart failures and falls back to a fresh offer', async (t) => {
  withFakeRtc(t);
  const signals = [];
  const mesh = new PartyMesh({
    api: makeApi(signals),
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }, { peerId: 'g1' }],
    iceReprobeMs: false,
  });
  t.after(() => mesh.stop());
  mesh.start();
  assert.ok(await waitFor(() => mesh.links.has('host') && signals.length === 1), 'initial link created');
  const link = mesh.links.get('host');
  link.dc.readyState = 'open';
  link.open = true;
  link.dc.onopen();
  FakePC.statsFn = () => { throw new Error('getStats failed'); };
  const first = await mesh._maybeReprobeIce();
  assert.equal(first.action, 'error');
  assert.equal(mesh.stats().iceReprobeErrors, 1);
  assert.equal(mesh.links.get('host'), link, 'stats failure keeps the active link');
  // Restart failure falls back to a fresh direct offer instead of leaving the link stuck mid-restart.
  FakePC.statsFn = () => makeStats({ localType: 'relay', remoteType: 'srflx' });
  link.pc.createOffer = async () => { throw new Error('restart offer failed'); };
  const second = await mesh._maybeReprobeIce();
  assert.equal(second.action, 'error');
  assert.equal(mesh.stats().iceReprobeErrors, 2);
  assert.ok(await waitFor(() => mesh.iceReprobeOffers === 1 && mesh.links.get('host') !== link && signals.length >= 2), 'fresh offer fallback');
  assert.equal(mesh.stats().iceReprobeRestarts, 1);
  assert.equal(link.pc.closed, true);
});

test('PartyMesh ICE reprobe options validate, skip on host, and stay disabled for forceRelay / zero interval', async (t) => {
  withFakeRtc(t);
  assert.equal(DEFAULT_ICE_REPROBE_MS, 30000);
  const base = { api: makeApi([]), peerId: 'g1', hostPeerId: 'host', peers: [] };
  assert.throws(() => new PartyMesh({ ...base, iceReprobeMs: -1 }), RangeError);
  assert.throws(() => new PartyMesh({ ...base, iceReprobeMs: Number.POSITIVE_INFINITY }), RangeError);
  assert.throws(() => new PartyMesh({ ...base, iceReprobeMs: '30000' }), TypeError);
  const disabled = new PartyMesh({ ...base, iceReprobeMs: false });
  assert.equal(disabled.iceReprobeMs, 0);

  const hostSignals = [];
  const host = new PartyMesh({
    api: makeApi(hostSignals),
    peerId: 'host',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }, { peerId: 'g1' }],
    iceReprobeMs: 8,
  });
  t.after(() => host.stop());
  host.start();
  assert.ok(await waitFor(() => host.iceReprobeSkips >= 1), 'host skipped reprobe tick');
  assert.equal(host.iceReprobeOffers, 0);
  assert.equal(host.iceReprobeRestarts, 0);
  assert.equal(host.iceReprobeErrors, 0);
  host.stop();
  assert.equal(host._reprobeTimer, null);

  const relaySignals = [];
  const relayOnly = new PartyMesh({
    api: makeApi(relaySignals),
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }],
    forceRelay: true,
    iceReprobeMs: 5,
  });
  t.after(() => relayOnly.stop());
  relayOnly.start();
  assert.equal(relayOnly._reprobeTimer, null);
  await sleep(25);
  assert.equal(relayOnly.iceReprobeTicks, 0);
  assert.equal(relayOnly.iceReprobeOffers, 0);
  assert.equal(relaySignals.length, 0);

  const zeroSignals = [];
  const zero = new PartyMesh({
    api: makeApi(zeroSignals),
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }],
    iceReprobeMs: 0,
  });
  t.after(() => zero.stop());
  zero.start();
  assert.ok(await waitFor(() => zero.links.has('host') && zeroSignals.length === 1), 'initial offer sent');
  await sleep(20);
  assert.equal(zero._reprobeTimer, null);
  assert.equal(zero.iceReprobeTicks, 0);
  assert.equal(zero.iceReprobeOffers, 0);
  assert.equal(zeroSignals.length, 1, 'no periodic re-offers when reprobing is disabled');
});

test('PartyMesh reconnect options validate and bounded backoff respects min/max/jitter', (t) => {
  withFakeRtc(t);
  assert.equal(DEFAULT_RECONNECT_MIN_MS, 250);
  assert.equal(DEFAULT_RECONNECT_MAX_MS, 5000);
  assert.equal(DEFAULT_RECONNECT_JITTER, 0.2);
  const base = { api: makeApi([]), peerId: 'g1', hostPeerId: 'host', peers: [{ peerId: 'host' }], iceReprobeMs: false };
  assert.throws(() => new PartyMesh({ ...base, reconnect: 'yes' }), /reconnect must be a boolean/);
  assert.throws(() => new PartyMesh({ ...base, reconnectMinMs: -1 }), /reconnectMinMs/);
  assert.throws(() => new PartyMesh({ ...base, reconnectMaxMs: 10, reconnectMinMs: 20 }), /reconnectMaxMs/);
  assert.throws(() => new PartyMesh({ ...base, reconnectJitter: 1.5 }), /reconnectJitter/);
  assert.throws(() => new PartyMesh({ ...base, random: 'nope' }), /random must be a function/);

  const mesh = new PartyMesh({ ...base, reconnectMinMs: 25, reconnectMaxMs: 100, reconnectJitter: 0, random: () => 0.5 });
  assert.deepEqual([0, 1, 2, 3, 10].map((i) => mesh._reconnectDelayMs(i)), [25, 50, 100, 100, 100]);
  const jittered = new PartyMesh({ ...base, reconnectMinMs: 25, reconnectMaxMs: 100, reconnectJitter: 0.2, random: () => 1 });
  assert.deepEqual([0, 1, 2, 3].map((i) => jittered._reconnectDelayMs(i)), [30, 60, 100, 100]);
  const lowJittered = new PartyMesh({ ...base, reconnectMinMs: 25, reconnectMaxMs: 100, reconnectJitter: 0.2, random: () => 0 });
  assert.deepEqual([0, 1, 2].map((i) => lowJittered._reconnectDelayMs(i)), [20, 40, 80]);
  const fallbackRandom = new PartyMesh({ ...base, reconnectMinMs: 25, reconnectMaxMs: 100, reconnectJitter: 0, random: () => Number.NaN });
  assert.equal(fallbackRandom._reconnectDelayMs(0), 25);
  assert.equal(fallbackRandom.stats().reconnect, true);
  assert.equal(fallbackRandom.stats().reconnectPending, false);
});

test('PartyMesh guest auto-reconnects after pc failure, dc close and pc closed with fresh offers', async (t) => {
  withFakeRtc(t);
  const signals = [];
  const events = [];
  const mesh = new PartyMesh({
    api: makeApi(signals),
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }, { peerId: 'g1' }],
    iceReprobeMs: false,
    reconnectMinMs: 25,
    reconnectMaxMs: 100,
    reconnectJitter: 0,
    random: () => 0.5,
    onEvent: (type, payload) => events.push({ type, payload }),
  });
  t.after(() => mesh.stop());
  mesh.start();
  assert.ok(await waitFor(() => mesh.links.has('host') && signals.length === 1), 'initial offer');
  const first = mesh.links.get('host');
  first.dc.readyState = 'open';
  first.dc.onopen();
  assert.equal(mesh.stats().open, 1);
  assert.equal(mesh.stats().reconnectSuccesses, 0, 'initial open is not a reconnect');

  // 1) RTCPeerConnection transitions to failed -> link dropped, reconnect timer armed, fresh offer after backoff.
  first.pc.connectionState = 'failed';
  first.pc.onconnectionstatechange();
  assert.equal(mesh.links.has('host'), false);
  assert.equal(first.pc.closed, true);
  assert.ok(events.some((e) => e.type === 'link' && e.payload.open === false));
  assert.equal(mesh.stats().reconnectPending, true);
  assert.equal(mesh.stats().reconnectLastReason, 'pc-failed');
  assert.equal(mesh.stats().reconnectLastDelayMs, 25);
  assert.equal(mesh.stats().reconnectScheduled, 1);
  assert.ok(await waitFor(() => mesh.links.has('host') && signals.length >= 2), 'fresh offer after pc-failed');
  const second = mesh.links.get('host');
  assert.notEqual(second, first);
  assert.equal(signals[1].type, 'offer');
  assert.equal(signals[1].to, 'host');
  assert.equal(mesh.stats().reconnectTicks, 1);
  assert.equal(mesh.stats().reconnectOffers, 1);
  second.dc.readyState = 'open';
  second.dc.onopen();
  assert.equal(mesh.stats().reconnectSuccesses, 1);
  assert.equal(mesh.stats().reconnectAttempts, 0);
  assert.equal(mesh.stats().reconnectPending, false);
  assert.ok(events.some((e) => e.type === 'reconnect' && e.payload.peerId === 'host'));

  // 2) DataChannel closes unexpectedly -> link false, link dropped, reconnect succeeds.
  const linkFalseBefore = events.filter((e) => e.type === 'link' && e.payload.open === false).length;
  second.dc.readyState = 'closed';
  second.dc.onclose();
  assert.equal(mesh.links.has('host'), false);
  assert.equal(events.filter((e) => e.type === 'link' && e.payload.open === false).length, linkFalseBefore + 1);
  assert.equal(mesh.stats().reconnectLastReason, 'dc-closed');
  assert.ok(await waitFor(() => mesh.links.has('host') && signals.length >= 3), 'fresh offer after dc-closed');
  const third = mesh.links.get('host');
  third.dc.readyState = 'open';
  third.dc.onopen();
  assert.equal(mesh.stats().reconnectSuccesses, 2);
  assert.equal(mesh.stats().reconnectTicks, 2);
  assert.equal(mesh.stats().reconnectOffers, 2);

  // 3) PeerConnection reports closed -> reconnect again.
  third.pc.connectionState = 'closed';
  third.pc.onconnectionstatechange();
  assert.ok(events.some((e) => e.type === 'link' && e.payload.open === false));
  assert.equal(mesh.stats().reconnectLastReason, 'pc-closed');
  assert.ok(await waitFor(() => mesh.links.has('host') && signals.length >= 4), 'fresh offer after pc-closed');
  const fourth = mesh.links.get('host');
  assert.notEqual(fourth, third);
  assert.ok(fourth.pc);
  const signalsAtStop = signals.length;
  mesh.stop();
  assert.equal(mesh._reconnectTimer, null);
  assert.equal(mesh.stats().reconnectPending, false);
  await sleep(50);
  assert.equal(signals.length, signalsAtStop, 'no reconnect activity after stop()');
});

test('PartyMesh reconnect cancels on peer-left, resets on host reset and respects reconnect/forceRelay flags', async (t) => {
  withFakeRtc(t);
  const signals = [];
  const mesh = new PartyMesh({
    api: makeApi(signals),
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }, { peerId: 'g1' }],
    iceReprobeMs: false,
    reconnectMinMs: 40,
    reconnectMaxMs: 80,
    reconnectJitter: 0,
  });
  t.after(() => mesh.stop());
  mesh.start();
  assert.ok(await waitFor(() => mesh.links.has('host') && signals.length === 1), 'initial offer');
  const first = mesh.links.get('host');
  first.pc.connectionState = 'failed';
  first.pc.onconnectionstatechange();
  assert.equal(mesh.stats().reconnectPending, true);
  const cancelsBefore = mesh.stats().reconnectCancels;
  mesh._dispatch({ type: 'peer-left', data: { peerId: 'host' } });
  assert.equal(mesh.stats().reconnectPending, false);
  assert.equal(mesh.stats().reconnectCancels, cancelsBefore + 1);
  await sleep(70);
  assert.equal(signals.length, 1, 'peer-left cancels the pending reconnect timer');

  // Host reset drops the link and immediately sends a fresh offer without waiting for backoff.
  // Create a pending timer first via another failed link.
  mesh._applyTopology([{ peerId: 'host' }, { peerId: 'g1' }], 'host');
  assert.ok(await waitFor(() => mesh.links.has('host') && signals.length === 2), 'topology re-offer');
  const second = mesh.links.get('host');
  second.pc.connectionState = 'failed';
  second.pc.onconnectionstatechange();
  assert.equal(mesh.stats().reconnectPending, true);
  mesh._dispatch({ type: 'reset', from: 'host', data: {} });
  assert.equal(mesh.stats().reconnectPending, false);
  assert.ok(await waitFor(() => mesh.links.has('host') && signals.length === 3), 'reset triggers immediate offer');
  assert.equal(mesh.stats().reconnectTicks, 0, 'immediate reset offer does not count as a reconnect tick');
  mesh.stop();

  // reconnect:false disables automatic re-offers after failure.
  const disabledSignals = [];
  const disabled = new PartyMesh({
    api: makeApi(disabledSignals),
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }],
    iceReprobeMs: false,
    reconnect: false,
  });
  t.after(() => disabled.stop());
  disabled.start();
  assert.ok(await waitFor(() => disabled.links.has('host') && disabledSignals.length === 1), 'initial offer');
  const disabledLink = disabled.links.get('host');
  disabledLink.pc.connectionState = 'failed';
  disabledLink.pc.onconnectionstatechange();
  assert.equal(disabled.stats().reconnectPending, false);
  assert.equal(disabled.stats().reconnectScheduled, 0);
  await sleep(30);
  assert.equal(disabledSignals.length, 1);
  disabled.stop();

  // forceRelay never schedules reconnect attempts.
  const relaySignals = [];
  const relay = new PartyMesh({
    api: makeApi(relaySignals),
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }],
    forceRelay: true,
    iceReprobeMs: false,
    reconnectMinMs: 5,
    reconnectMaxMs: 10,
  });
  t.after(() => relay.stop());
  relay.start();
  assert.equal(relay._scheduleReconnect('host', 'test'), false);
  assert.equal(relay.stats().reconnectPending, false);
  await sleep(20);
  assert.equal(relaySignals.length, 0);
  relay.stop();
});

test('PartyMesh reconnects after a signal failure during offer and resets attempts on open', async (t) => {
  withFakeRtc(t);
  const signals = [];
  let attempts = 0;
  const api = {
    ice: async () => ({ iceServers: [] }),
    signal: async (payload) => {
      attempts += 1;
      if (attempts === 1) throw new Error('signal unavailable');
      signals.push(payload);
      return {};
    },
    poll: async () => new Promise(() => {}),
  };
  const mesh = new PartyMesh({
    api,
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }],
    iceReprobeMs: false,
    reconnectMinMs: 15,
    reconnectMaxMs: 30,
    reconnectJitter: 0,
    random: () => 0.5,
  });
  t.after(() => mesh.stop());
  mesh.start();
  assert.ok(await waitFor(() => signals.length === 1 && mesh.links.has('host')), 'offer retried after signal failure');
  assert.equal(attempts, 2);
  assert.equal(mesh.stats().reconnectScheduled, 2, 'first timer plus the next watchdog armed on the tick');
  assert.equal(mesh.stats().reconnectTicks, 1);
  assert.equal(mesh.stats().reconnectOffers, 1);
  assert.equal(mesh.stats().reconnectLastReason, 'offer-failed');
  const link = mesh.links.get('host');
  link.dc.readyState = 'open';
  link.dc.onopen();
  assert.equal(mesh.stats().reconnectSuccesses, 1);
  assert.equal(mesh.stats().reconnectAttempts, 0);
  mesh.stop();
  assert.equal(mesh._reconnectTimer, null);
});