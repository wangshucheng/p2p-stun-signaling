import test from 'node:test';
import assert from 'node:assert/strict';
import {
  planBroadcast,
  PartyMesh,
  candidatePairIsRelay,
  candidatePairPath,
  summarizeIceStats,
  inferNatBehavior,
  inferNatBehaviorByFamily,
  DEFAULT_ICE_REPROBE_MS,
  DEFAULT_PATH_POLICY,
  DEFAULT_RECONNECT_MIN_MS,
  DEFAULT_RECONNECT_MAX_MS,
  DEFAULT_RECONNECT_JITTER,
} from '../public/js/net/mesh.js';
import { ApiError } from '../public/js/net/api.js';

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

test('PartyMesh attempt lifecycle: reprobe ticks never preempt an in-flight probe, deadline retries after expiry', async (t) => {
  withFakeRtc(t);
  const signals = [];
  const pathEvents = [];
  const mesh = new PartyMesh({
    api: makeApi(signals),
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }, { peerId: 'g1' }],
    iceReprobeMs: 6,
    directProbeMs: 200,
    reconnectMinMs: 15,
    reconnectMaxMs: 30,
    reconnectJitter: 0,
    random: () => 0.5,
    onEvent: (type, payload) => { if (type === 'path') pathEvents.push(payload); },
  });
  t.after(() => mesh.stop());
  assert.equal(mesh.iceReprobeMs, 6);
  mesh.start();
  assert.ok(await waitFor(() => signals.length >= 1 && mesh.links.has('host')), 'initial direct offer sent');
  const first = mesh.links.get('host');
  assert.equal(first.pc.cfg.iceTransportPolicy, undefined, 'first attempt uses full ICE');
  assert.equal(first.pc.offerCalls.length, 1);
  assert.equal(mesh.stats().pathState, 'direct-probing');
  // Several reprobe ticks happen while the attempt is still inside its 200ms deadline:
  // they must skip, never drop/replace the link.
  assert.ok(await waitFor(() => mesh.iceReprobeTicks >= 3), 'reprobe timer fired during the probe');
  assert.equal(mesh.links.get('host'), first, 'in-flight attempt was not preempted');
  assert.equal(first.pc.closed, false);
  assert.equal(signals.filter((s) => s.type === 'offer').length, 1, 'no replacement offer before the deadline');
  assert.ok(mesh.iceReprobeSkips >= 1);
  assert.equal(mesh.stats().attemptCancels, 0);
  // Deadline expiry fails the attempt and arms ONE retry (no watchdog preemption).
  assert.ok(await waitFor(() => signals.filter((s) => s.type === 'offer').length >= 2), 'retry offer after deadline');
  assert.equal(first.pc.closed, true);
  const stats = mesh.stats();
  assert.ok(stats.attempts >= 2);
  assert.ok(stats.attemptTimeouts >= 1);
  assert.ok(stats.attemptFailures >= 1);
  assert.ok(stats.consecutiveFailures >= 1);
  assert.equal(stats.attemptCancels, 0);
  assert.ok(stats.reconnectScheduled >= 1);
  assert.ok(stats.reconnectOffers >= 1);
  assert.equal(stats.iceReprobeErrors, 0);
  const offers = signals.filter((s) => s.type === 'offer');
  assert.ok(offers.every((s) => s.to === 'host' && s.data && s.data.sdp && s.data.sdp.type === 'offer' && !s.data.iceRestart));
  assert.ok(pathEvents.some((e) => e.to === 'direct-probing' && e.reason === 'attempt-start'));
  assert.ok(pathEvents.some((e) => e.reason === 'attempt-timeout' && e.to === 'signal-only'));
  const ticksBeforeStop = mesh.iceReprobeTicks;
  mesh.stop();
  assert.equal(mesh._reprobeTimer, null);
  await sleep(30);
  assert.equal(mesh.iceReprobeTicks, ticksBeforeStop, 'timer stops firing after stop()');
});

test('PartyMesh reprobe timer re-offers direct when no attempt is live and reconnect is disabled', async (t) => {
  withFakeRtc(t);
  const signals = [];
  const mesh = new PartyMesh({
    api: makeApi(signals),
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }, { peerId: 'g1' }],
    iceReprobeMs: 8,
    directProbeMs: 5,
    reconnect: false,
  });
  t.after(() => mesh.stop());
  mesh.start();
  assert.ok(await waitFor(() => signals.length >= 1 && mesh.links.has('host')), 'initial direct offer sent');
  // The first attempt times out at 5ms and reconnect is off, so the 8ms reprobe tick
  // re-offers a fresh direct connection.
  assert.ok(await waitFor(() => mesh.iceReprobeTicks >= 2 && mesh.iceReprobeOffers >= 1), 'reprobe timer re-offered');
  assert.ok(await waitFor(() => signals.filter((s) => s.type === 'offer').length >= 2), 'repeated direct offers');
  const offers = signals.filter((s) => s.type === 'offer');
  assert.ok(offers.every((s) => s.to === 'host' && s.data && s.data.sdp && s.data.sdp.type === 'offer' && !s.data.iceRestart));
  const stats = mesh.stats();
  assert.equal(stats.forceRelay, false);
  assert.equal(stats.iceReprobeMs, 8);
  assert.equal(stats.open, 0);
  assert.ok(stats.iceReprobeOffers >= 1);
  assert.ok(stats.attemptTimeouts >= 1);
  assert.equal(stats.iceReprobeErrors, 0);
  assert.equal(stats.reconnectScheduled, 0);
  assert.equal(stats.reconnectPending, false);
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
    // This test opens and breaks links rapidly on a simulated clock; treat every open
    // as established so the third failure does not legitimately enter the slow tier.
    minStableOpenMs: 0,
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
  assert.equal(mesh.stats().reconnectScheduled, 1, 'only the failed-offer timer; a live attempt arms no watchdog');
  assert.equal(mesh.stats().reconnectTicks, 1);
  assert.equal(mesh.stats().reconnectOffers, 1);
  assert.equal(mesh.stats().reconnectLastReason, 'offer-failed');
  assert.equal(mesh.stats().reconnectPending, false, 'no watchdog timer while the retried attempt is live');
  assert.equal(mesh.stats().attemptCancels, 0);
  assert.equal(mesh.stats().attemptFailures, 0, 'a signaling failure is not counted as a NAT probe failure');
  const link = mesh.links.get('host');
  link.dc.readyState = 'open';
  link.dc.onopen();
  assert.equal(mesh.stats().reconnectSuccesses, 1);
  assert.equal(mesh.stats().reconnectAttempts, 0);
  mesh.stop();
  assert.equal(mesh._reconnectTimer, null);
});

function localCandidate(id, candidateType, address, port, extra = {}) {
  return { id, type: 'local-candidate', candidateType, address, port, protocol: 'udp', ...extra };
}

function srflx(id, baseAddr, basePort, mappedAddr, mappedPort) {
  return {
    id,
    type: 'local-candidate',
    candidateType: 'srflx',
    address: mappedAddr,
    port: mappedPort,
    protocol: 'udp',
    relatedAddress: baseAddr,
    relatedPort: basePort,
  };
}

test('candidatePairPath/summarizeIceStats expose types, family, protocol, relay side and candidate counts', () => {
  const localRelay = new Map([
    ['l', { id: 'l', type: 'local-candidate', candidateType: 'relay', address: '203.0.113.9', port: 50000, protocol: 'udp' }],
    ['r', { id: 'r', type: 'remote-candidate', candidateType: 'srflx', address: '198.51.100.20', port: 40000, protocol: 'udp' }],
    ['p', { id: 'p', type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r', nominated: true, state: 'succeeded', bytesSent: 1234, bytesReceived: 5678 }],
  ]);
  let path = candidatePairPath(localRelay);
  assert.deepEqual(path, {
    localType: 'relay',
    remoteType: 'srflx',
    family: 'ipv4',
    protocol: 'udp',
    isRelay: true,
    relaySide: 'local',
    bytesSent: 1234,
    bytesReceived: 5678,
  });
  assert.equal(candidatePairPath(new Map()), null);
  assert.equal(candidatePairPath(null), null);

  const remoteRelay = new Map([
    ['l', { id: 'l', type: 'local-candidate', candidateType: 'host', address: '2408:8207::1', port: 50001, protocol: 'tcp' }],
    ['r', { id: 'r', type: 'remote-candidate', candidateType: 'relay', address: '2001:db8::2', port: 3478, protocol: 'tcp' }],
    ['p', { id: 'p', type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r', state: 'succeeded' }],
  ]);
  path = candidatePairPath(remoteRelay);
  assert.equal(path.localType, 'host');
  assert.equal(path.remoteType, 'relay');
  assert.equal(path.family, 'ipv6');
  assert.equal(path.protocol, 'tcp');
  assert.equal(path.relaySide, 'remote');
  assert.equal(path.isRelay, true);

  const gathered = new Map([
    ['c1', localCandidate('c1', 'host', '192.168.1.5', 50000)],
    ['c2', localCandidate('c2', 'srflx', '198.51.100.7', 40001, { relatedAddress: '192.168.1.5', relatedPort: 50000 })],
    ['c3', localCandidate('c3', 'srflx', '198.51.100.7', 40001, { relatedAddress: '192.168.1.5', relatedPort: 50000 })],
    ['c4', localCandidate('c4', 'relay', '203.0.113.9', 50000)],
    ['c5', localCandidate('c5', 'host', 'fe80::1', 50001)],
    ['c6', localCandidate('c6', 'host', '2408:8207::1', 50002)],
    ['c7', localCandidate('c7', 'srflx', '240e::5', 40002, { relatedAddress: '2408:8207::1', relatedPort: 50002 })],
    ['c8', localCandidate('c8', 'prflx', '198.51.100.8', 40003)],
    ['r1', { id: 'r1', type: 'remote-candidate', candidateType: 'relay', address: '2001:db8::9', port: 3478 }],
  ]);
  assert.deepEqual(summarizeIceStats(gathered), {
    host: 3,
    srflx: 3,
    prflx: 1,
    relay: 1,
    ipv4: 5,
    ipv6: 3,
    total: 8,
    globalIpv6: true,
  });
  const nonGlobalV6 = new Map([
    ['a', localCandidate('a', 'host', 'fe80::1', 50000)],
    ['b', localCandidate('b', 'host', 'fd00::1', 50001)],
    ['c', localCandidate('c', 'host', '::1', 50002)],
    ['d', localCandidate('d', 'host', '::ffff:192.168.1.5', 50003)],
  ]);
  assert.equal(summarizeIceStats(nonGlobalV6).globalIpv6, false);
  assert.equal(summarizeIceStats(nonGlobalV6).ipv6, 3);
});

test('inferNatBehavior fingerprints EIM vs ADM per address family (heuristic only)', () => {
  const eim = new Map([
    ['a', srflx('a', '192.168.1.5', 50000, '198.51.100.7', 40001)],
    ['b', srflx('b', '192.168.1.5', 50000, '198.51.100.7', 40001)],
  ]);
  assert.equal(inferNatBehavior(eim, { stunUrlCount: 2 }), 'eim');
  assert.equal(inferNatBehavior(eim, { stunUrlCount: 1 }), 'unknown', 'needs at least two distinct STUN destinations');

  const adm = new Map([
    ['a', srflx('a', '192.168.1.5', 50000, '198.51.100.7', 40001)],
    ['b', srflx('b', '192.168.1.5', 50000, '198.51.100.7', 40002)],
  ]);
  assert.equal(inferNatBehavior(adm, { stunUrlCount: 2 }), 'adm');
  assert.equal(inferNatBehavior(adm, { stunUrlCount: 1 }), 'adm');

  const admV4eimV6 = new Map([
    ...adm,
    ['c', srflx('c', '2408:8207::1', 50002, '240e::5', 40001)],
    ['d', srflx('d', '2408:8207::1', 50002, '240e::5', 40001)],
  ]);
  assert.deepEqual(inferNatBehaviorByFamily(admV4eimV6, { stunUrlCount: 2 }), { ipv4: 'adm', ipv6: 'eim' });
  assert.deepEqual(inferNatBehaviorByFamily(admV4eimV6, { stunUrlCount: 1 }), { ipv4: 'adm', ipv6: 'unknown' });
  assert.equal(inferNatBehavior(admV4eimV6, { stunUrlCount: 2 }), 'adm');

  // Separate local sockets each with their own single mapping are ambiguous, not EIM.
  const ambiguous = new Map([
    ['a', srflx('a', '192.168.1.5', 50000, '198.51.100.7', 40001)],
    ['b', srflx('b', '192.168.1.5', 50001, '198.51.100.7', 40002)],
  ]);
  assert.equal(inferNatBehavior(ambiguous, { stunUrlCount: 2 }), 'unknown');
  assert.equal(inferNatBehavior(new Map(), { stunUrlCount: 2 }), 'unknown');
});

test('PartyMesh escalates to relay-only after repeated failures with TURN, falls back to all, and backs off slowly', async (t) => {
  withFakeRtc(t);
  const signals = [];
  const pathEvents = [];
  let iceCalls = 0;
  const api = {
    ice: async () => {
      iceCalls += 1;
      return {
        iceServers: [{ urls: 'turn:relay.example:3478', username: 'u', credential: 'c' }],
        stunUrls: ['stun:a.example:3478', 'stun:b.example:3478'],
        hasTurn: true,
        ttlSec: 3600,
        pathPolicy: { gatherBudgetMs: 4 },
      };
    },
    signal: async (payload) => { signals.push(payload); return {}; },
    poll: async () => new Promise(() => {}),
  };
  const mesh = new PartyMesh({
    api,
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }, { peerId: 'g1' }],
    iceReprobeMs: 20,
    reprobeMaxMs: 80,
    directProbeMs: 25,
    turnProbeMs: 25,
    reconnectMinMs: 5,
    reconnectMaxMs: 10,
    reconnectJitter: 0,
    random: () => 0.5,
    onEvent: (type, payload) => { if (type === 'path') pathEvents.push(payload); },
  });
  t.after(() => mesh.stop());
  mesh.start();
  assert.ok(await waitFor(() => FakePC.instances.length >= 1), 'attempt 1 started');
  assert.ok(await waitFor(() => mesh.stats().attemptTimeouts >= 1), 'attempt 1 timed out');
  assert.equal(FakePC.instances[0].cfg.iceTransportPolicy, undefined);
  assert.equal(mesh.stats().hasTurn, true);
  assert.ok(await waitFor(() => FakePC.instances.length >= 2), 'attempt 2 started');
  assert.equal(FakePC.instances[1].cfg.iceTransportPolicy, undefined);
  assert.ok(await waitFor(() => FakePC.instances.length >= 3, 1000), 'attempt 3 started');
  assert.equal(FakePC.instances[2].cfg.iceTransportPolicy, 'relay', 'third attempt is relay-only after 2 failures with TURN');
  assert.equal(mesh.stats().relayOnlyAttempts, 1);
  assert.ok(pathEvents.some((e) => e.to === 'turn-probing'));
  assert.ok(await waitFor(() => mesh.stats().consecutiveFailures >= 3, 1000), 'relay attempt timed out');
  assert.equal(mesh.stats().turnUnavailable, true);
  assert.equal(mesh.stats().reprobeDelayMs, 20);
  assert.equal(mesh.stats().reconnectLastDelayMs, 20, 'slow tier starts at iceReprobeMs');
  assert.ok(await waitFor(() => FakePC.instances.length >= 4, 1000), 'attempt 4 started after slow backoff');
  assert.equal(FakePC.instances[3].cfg.iceTransportPolicy, undefined, 'turnUnavailable returns to mode=all');
  assert.equal(mesh.stats().pathState, 'direct-probing');
  assert.equal(mesh.stats().relayOnlyAttempts, 1);
  assert.ok(pathEvents.some((e) => e.to === 'signal-only'));
  assert.ok(mesh.stats().turnCredentialRefreshCount >= 1, 'missing relay candidates in all-mode refreshed /api/ice');
  assert.ok(iceCalls >= 2);
  // After another all-mode failure, the refresh makes TURN worth exactly one retry.
  assert.ok(await waitFor(() => FakePC.instances.length >= 5, 1500), 'attempt 5 started');
  assert.equal(FakePC.instances[4].cfg.iceTransportPolicy, 'relay', 'refreshed credentials trigger one relay retry');
  assert.deepEqual(
    [3, 4, 5, 6, 7, 12].map((cf) => { mesh.consecutiveFailures = cf; return mesh._slowReprobeDelayMs(); }),
    [20, 40, 80, 80, 80, 80],
  );
});

test('PartyMesh without TURN never uses iceTransportPolicy=relay and enters slow retry after 3 failures', async (t) => {
  withFakeRtc(t);
  const signals = [];
  const mesh = new PartyMesh({
    api: makeApi(signals),
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }],
    iceReprobeMs: 15,
    reprobeMaxMs: 40,
    directProbeMs: 8,
    reconnectMinMs: 3,
    reconnectMaxMs: 6,
    reconnectJitter: 0,
    random: () => 0.5,
  });
  t.after(() => mesh.stop());
  mesh.start();
  assert.ok(await waitFor(() => mesh.stats().consecutiveFailures >= 3, 1000), 'three consecutive failures');
  assert.ok(FakePC.instances.length >= 3);
  assert.equal(FakePC.instances.every((pc) => pc.cfg.iceTransportPolicy === undefined), true);
  const stats = mesh.stats();
  assert.equal(stats.hasTurn, false);
  assert.equal(stats.relayOnlyAttempts, 0);
  assert.equal(stats.turnUnavailable, false);
  assert.equal(stats.attemptCancels, 0);
  assert.ok(stats.attemptTimeouts >= 3);
  assert.ok(stats.reprobeDelayMs >= 15, 'slow retry delay active');
  mesh.stop();
});

test('PartyMesh refreshes /api/ice credentials near TTL expiry and applies server pathPolicy under constructor overrides', async (t) => {
  withFakeRtc(t);
  const signals = [];
  let iceCalls = 0;
  const api = {
    ice: async () => {
      iceCalls += 1;
      return {
        iceServers: [{ urls: 'turn:relay.example', username: `u${iceCalls}`, credential: 'c' }],
        hasTurn: true,
        ttlSec: 100,
        pathPolicy: {
          directProbeMs: 5,
          gatherBudgetMs: 4,
          reprobeBaseMs: 7,
          credentialRefreshMarginMs: 10000,
          relayOnlyAfterFailures: 5,
        },
      };
    },
    signal: async (payload) => { signals.push(payload); return {}; },
    poll: async () => new Promise(() => {}),
  };
  const mesh = new PartyMesh({
    api,
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }],
    iceReprobeMs: false,
    reconnect: false,
  });
  t.after(() => mesh.stop());
  mesh.start();
  assert.ok(await waitFor(() => mesh.stats().hasTurn === true), 'initial ice fetched');
  assert.equal(iceCalls, 1);
  const policy = mesh.stats().pathPolicy;
  assert.equal(policy.directProbeMs, 5, 'server pathPolicy applied');
  assert.equal(policy.relayOnlyAfterFailures, 5);
  assert.equal(policy.turnProbeMs, DEFAULT_PATH_POLICY.turnProbeMs, 'unspecified fields fall back to client defaults');
  assert.equal(mesh.iceReprobeMs, 0, 'explicit iceReprobeMs:false wins over server reprobeBaseMs');
  // Age the cached TURN credentials past ttlSec - credentialRefreshMarginMs (100s - 10s).
  mesh._iceMeta.fetchedAt = Date.now() - 95000;
  const cfg = await mesh._rtcConfig();
  assert.equal(iceCalls, 2, 'near-expiry TURN credentials trigger a refresh');
  assert.equal(mesh.stats().turnCredentialRefreshCount, 1);
  assert.equal(cfg.iceServers[0].username, 'u2');
  assert.ok(mesh.stats().turnCredentialAgeSec <= 1);
  // An explicit constructor option still wins over the server policy.
  const override = new PartyMesh({
    api: makeApi([]),
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }],
    directProbeMs: 9,
    iceReprobeMs: false,
  });
  assert.equal(override.stats().pathPolicy.directProbeMs, 9);
  // Without an explicit iceReprobeMs, server reprobeBaseMs drives the reprobe interval.
  const serverProbed = new PartyMesh({
    api: {
      ice: async () => ({ iceServers: [], hasTurn: false, pathPolicy: { reprobeBaseMs: 7 } }),
      signal: async () => ({}),
      poll: async () => new Promise(() => {}),
    },
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }],
    reconnect: false,
  });
  t.after(() => serverProbed.stop());
  serverProbed.start();
  assert.ok(await waitFor(() => serverProbed.iceReprobeMs === 7), 'server reprobeBaseMs applied');
  assert.ok(serverProbed._reprobeTimer, 'reprobe timer restarted with server interval');
  serverProbed.stop();
});

test('PartyMesh candidate signaling retries once on 429 honoring Retry-After and counts terminal failures', async (t) => {
  withFakeRtc(t);
  const signals = [];
  let candidateCalls = 0;
  let rateLimitOnce = true;
  const api = {
    ice: async () => ({ iceServers: [] }),
    signal: async (payload) => {
      if (payload.type === 'candidate') {
        candidateCalls += 1;
        if (rateLimitOnce) {
          rateLimitOnce = false;
          const err = new ApiError(429, 'RATE_LIMITED', 'slow down');
          err.retryAfterSec = 0.1;
          throw err;
        }
      }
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
    reconnect: false,
  });
  t.after(() => mesh.stop());
  mesh.start();
  assert.ok(await waitFor(() => mesh.links.has('host') && signals.some((s) => s.type === 'offer')), 'offer sent');
  const link = mesh.links.get('host');
  link.pc.onicecandidate({ candidate: { toJSON: () => ({ candidate: 'candidate:1 1 udp 1 192.168.1.5 50000 typ host' }) } });
  assert.ok(await waitFor(() => signals.filter((s) => s.type === 'candidate').length === 1, 600), 'candidate retried after 429');
  assert.equal(candidateCalls, 2);
  assert.equal(mesh.stats().candidateSignalErrors, 0);
  // A second 429 (after the retry) is terminal and counted, without blocking the caller.
  let failCalls = 0;
  mesh.api = {
    ...api,
    signal: async (payload) => {
      if (payload.type === 'candidate') {
        failCalls += 1;
        const err = new ApiError(429, 'RATE_LIMITED', 'slow down');
        err.retryAfterSec = 0.1;
        throw err;
      }
      return {};
    },
  };
  link.pc.onicecandidate({ candidate: { toJSON: () => ({ candidate: 'candidate:2 1 udp 1 192.168.1.5 50001 typ host' }) } });
  assert.ok(await waitFor(() => failCalls === 2 && mesh.stats().candidateSignalErrors === 1, 700), 'terminal candidate failure counted once');
});

test('PartyMesh reports path state direct-probing -> direct, lastPair, candidates and path events', async (t) => {
  withFakeRtc(t);
  const signals = [];
  const pathEvents = [];
  const mesh = new PartyMesh({
    api: makeApi(signals),
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }, { peerId: 'g1' }],
    iceReprobeMs: false,
    minStableOpenMs: 0,
    onEvent: (type, payload) => { if (type === 'path') pathEvents.push(payload); },
  });
  t.after(() => mesh.stop());
  FakePC.statsFn = () => makeStats({ localType: 'host', remoteType: 'srflx' });
  mesh.start();
  assert.ok(await waitFor(() => mesh.links.has('host') && signals.length >= 1), 'link created');
  const link = mesh.links.get('host');
  assert.equal(mesh.stats().pathState, 'direct-probing');
  assert.equal(link.pc.cfg.iceServers.length, 0);
  link.dc.readyState = 'open';
  link.open = true;
  link.dc.onopen();
  assert.equal(mesh.stats().pathState, 'direct');
  assert.ok(await waitFor(() => mesh.stats().lastPair && mesh.stats().lastPair.localType === 'host'), 'selected pair recorded');
  assert.ok(await waitFor(() => mesh.stats().candidates && mesh.stats().candidates.host === 1), 'candidate summary recorded');
  const stats = mesh.stats();
  assert.equal(stats.lastPair.isRelay, false);
  assert.equal(stats.lastPair.relaySide, null);
  assert.equal(stats.turnRelayLinks, 0);
  assert.equal(stats.turnBytesSent, 0);
  assert.equal(stats.hasIpv6, false);
  assert.ok(pathEvents.some((e) => e.from === 'direct-probing' && e.to === 'direct'));
  assert.ok(pathEvents.every((e) => e.state === e.to && e.from && e.at > 0));
});

test('PartyMesh in-place ICE restart respects restartProbeMs and counts restart timeouts when still relayed', async (t) => {
  withFakeRtc(t);
  const signals = [];
  const mesh = new PartyMesh({
    api: makeApi(signals),
    peerId: 'g1',
    hostPeerId: 'host',
    peers: [{ peerId: 'host' }],
    iceReprobeMs: false,
    restartProbeMs: 30,
    minStableOpenMs: 0,
  });
  t.after(() => mesh.stop());
  FakePC.statsFn = () => makeStats({ localType: 'relay', remoteType: 'srflx' });
  mesh.start();
  assert.ok(await waitFor(() => mesh.links.has('host') && signals.length >= 1), 'link created');
  const link = mesh.links.get('host');
  link.dc.readyState = 'open';
  link.open = true;
  link.dc.onopen();
  assert.ok(await waitFor(() => mesh.stats().pathState === 'turn'), 'relay pair classified as turn');
  const first = await mesh._maybeReprobeIce();
  assert.equal(first.action, 'restart');
  assert.equal(mesh.stats().restarts, 1);
  const second = await mesh._maybeReprobeIce();
  assert.equal(second.action, 'busy', 'no second restart inside restartProbeMs');
  assert.equal(mesh.stats().restarts, 1);
  assert.ok(await waitFor(() => mesh.stats().restartTimeouts >= 1, 400), 'restart check timed out on relay pair');
  assert.equal(mesh.stats().pathState, 'turn');
  assert.equal(mesh.links.get('host'), link, 'DataChannel/link kept');
  assert.equal(link.dc.readyState, 'open');
});