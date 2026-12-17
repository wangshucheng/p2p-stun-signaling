import test from 'node:test';
import assert from 'node:assert/strict';
import { planBroadcast, PartyMesh, candidatePairIsRelay, DEFAULT_ICE_REPROBE_MS } from '../public/js/net/mesh.js';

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