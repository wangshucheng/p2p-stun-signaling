import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('/shared/')) {
      return {
        url: pathToFileURL(path.join(ROOT, 'src/shared', specifier.slice('/shared/'.length))).href,
        shortCircuit: true,
      };
    }
    if (specifier.startsWith('/chain/')) {
      return {
        url: pathToFileURL(path.join(ROOT, 'src/chain', specifier.slice('/chain/'.length))).href,
        shortCircuit: true,
      };
    }
    if (specifier.startsWith('.') && context.parentURL && context.parentURL.startsWith('file:')) {
      const fromDisk = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
      const virtualChainRoot = path.join(ROOT, 'public', 'chain') + path.sep;
      if (fromDisk.startsWith(virtualChainRoot) && fromDisk.endsWith('.js')) {
        return {
          url: pathToFileURL(path.join(ROOT, 'src', 'chain', fromDisk.slice(virtualChainRoot.length))).href,
          shortCircuit: true,
        };
      }
    }
    return next(specifier, context);
  },
});

const {
  ChainPartySession,
  shouldUseChainParty,
  deriveChainSeedFromSecret,
} = await import('../public/js/game/chain-party-session.js');
const { REPLAY_MAX_FRAMES } = await import('/shared/replay.js');
const { keyPairFromSeed, signBytes, verifyBytes } = await import('/chain/keys-pure.js');
const { signFeeRecord, decodeFeeRecord, verifyFeeRecord } = await import('/chain/protocol.js');
const { bytesToHex, hexToBytes } = await import('/chain/bytes.js');

class FakeWorker {
  constructor() {
    /** @type {any[]} */
    this.sent = [];
    /** @type {((ev: any) => void) | null} */
    this.onmessage = null;
    this.terminated = false;
    this.playerSeeds = {};
    this.feeSignReject = false;
  }
  postMessage(m) {
    this.sent.push(m);
    if (m && m.t === 'init' && m.myPlayerSeeds) this.playerSeeds = { ...m.myPlayerSeeds };
    if (m && m.t === 'signFee') {
      queueMicrotask(() => {
        if (this.terminated) return;
        if (this.feeSignReject) {
          this.emitToMain({ t: 'feeSignResult', requestId: m.requestId, pid: m.pid, ok: false, error: '模拟 Worker 拒签' });
          return;
        }
        const seedHex = this.playerSeeds[String(m.pid)];
        if (!seedHex) {
          this.emitToMain({ t: 'feeSignResult', requestId: m.requestId, pid: m.pid, ok: false, error: 'Worker 内无此座位私钥' });
          return;
        }
        const seed = hexToBytes(seedHex);
        const kp = keyPairFromSeed(seed);
        const rec = signFeeRecord({
          sessionId: hexToBytes(m.sessionIdHex), pubkey: kp.publicKey, playerId: m.pid,
          kind: Number(m.entry.kind), amount: BigInt(m.entry.amount), nonce: Number(m.entry.nonce),
        }, (buf) => signBytes(seed, buf));
        seed.fill(0);
        this.emitToMain({ t: 'feeSignResult', requestId: m.requestId, pid: m.pid, ok: true, feeRecordHex: bytesToHex(rec.bytes) });
      });
    }
  }
  emitToMain(m) { if (this.onmessage) this.onmessage({ data: m }); }
  terminate() { this.terminated = true; }
}

function memoryStorage(init = {}) {
  const map = new Map(Object.entries(init));
  return {
    get length() { return map.size; },
    key(i) { return [...map.keys()][i] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    dump() { return Object.fromEntries(map); },
  };
}

function flush(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function baseSnapshot(overrides = {}) {
  return {
    renderCoreState: null,
    mg: null,
    mgResult: null,
    phaseLabel: 'playing',
    epoch: 1,
    confirmedEpoch: 0,
    view: 0,
    minerPhase: null,
    isPredicted: false,
    confirmedRootHex: 'aa'.repeat(32),
    finished: false,
    resultCode: null,
    winnerId: null,
    winnerSeat: 255,
    localMinerCount: 4,
    localIndependentMinerCount: 0,
    localFallbackMinerCount: 4,
    anomaly: false,
    needsSync: false,
    bankSettled: false,
    logicFrame: 0,
    confirmedNonEmptyPayloadCounts: [0, 0],
    recentBlocks: [],
    ...overrides,
  };
}

test('shouldUseChainParty respects URL flags and storage disable switch', () => {
  assert.equal(shouldUseChainParty({ search: '', storage: null }), true);
  assert.equal(shouldUseChainParty({ search: '?chain=1', storage: null }), false);
  assert.equal(shouldUseChainParty({ search: '?chain=1&duel=1', storage: null }), false);
  assert.equal(shouldUseChainParty({ search: '?chain=0', storage: null }), false);
  assert.equal(shouldUseChainParty({ search: '?fx=off', storage: null }), true);
  const disabled = memoryStorage({ pummel_chain_disabled: '1' });
  assert.equal(shouldUseChainParty({ search: '', storage: disabled }), false);
  assert.equal(shouldUseChainParty({ search: '?chain=1', storage: disabled }), false);
  const enabledStorage = memoryStorage({ pummel_chain_disabled: '0' });
  assert.equal(shouldUseChainParty({ search: '?fx=off', storage: enabledStorage }), true);
});

test('deriveChainSeedFromSecret returns a stable 32-byte seed', () => {
  const a = deriveChainSeedFromSecret('secret-one-abcdefghijklmnop');
  const b = deriveChainSeedFromSecret('secret-one-abcdefghijklmnop');
  const c = deriveChainSeedFromSecret('secret-two-abcdefghijklmnop');
  assert.ok(a instanceof Uint8Array);
  assert.equal(a.length, 32);
  assert.equal(bytesToHex(a), bytesToHex(b));
  assert.notEqual(bytesToHex(a), bytesToHex(c));
});

test('local ChainPartySession boots via fake Worker, maps UI surface and dismisses results', async () => {
  const storage = memoryStorage();
  const s = new ChainPartySession({
    mode: 'local',
    localCfg: { humans: ['甲', '乙'], bots: 1, settings: { boardId: 'volcano', trophiesToWin: 5, minigameEveryRounds: 1 } },
    getInput: (scheme) => ({ left: scheme === 0, right: scheme === 1 }),
    WorkerCtor: FakeWorker,
    storage,
    api: null,
  });
  assert.equal(s.isChainNative, true);
  assert.equal(s.mode, 'local');
  assert.equal(s.sourceMode, 'local');
  assert.equal(s.state, null);
  assert.equal(s.mg, null);
  assert.equal(s.phaseLabel, 'playing');

  const sent = s.worker.sent;
  const init = sent.find((m) => m.t === 'init');
  assert.ok(init, 'init message sent');
  assert.equal(init.sessionKind, 'local');
  assert.deepEqual(init.myPids, [0, 1]);
  assert.equal(init.myPeerId, 'local');
  assert.equal(init.memberPeerIds.length, 0);
  assert.equal(typeof init.params.k, 'number');
  assert.equal(typeof init.myPlayerSeeds['0'], 'string');
  assert.equal(init.myPlayerSeeds['0'].length, 64);
  assert.notEqual(init.myPlayerSeeds['0'], init.myPlayerSeeds['1']);

  const assign = sent.find((m) => m.t === 'assignMiners');
  assert.ok(assign);
  assert.equal(assign.slots.length, 4);
  assert.ok(assign.slots.every((slot) => slot.isFallback === true));
  assert.equal(Object.keys(assign.endpointMap).length, 4);
  assert.equal(Object.keys(assign.endpointOwners).length, 4);

  const startLocal = sent.find((m) => m.t === 'startLocal');
  assert.ok(startLocal);
  assert.equal(startLocal.roster.length, 3);
  assert.deepEqual(startLocal.roster.map((r) => r.id), ['h1', 'h2', 'bot:2']);
  assert.deepEqual(startLocal.roster.map((r) => r.isBot), [false, false, true]);
  assert.equal(startLocal.roster[0].name, '甲');
  assert.equal(startLocal.roster[2].name, '机器人1');
  assert.equal(startLocal.seedHex32.length, 64);
  assert.deepEqual(startLocal.settings, { boardId: 'volcano', trophiesToWin: 5, minigameEveryRounds: 1 });
  assert.match(storage.getItem('pummel_local_chain_root_v1') || '', /^[0-9a-f]{64}$/);

  // controlledIds falls back to local humans before any snapshot, then follows the state seats.
  assert.deepEqual([...s.controlledIds()].sort(), ['h1', 'h2']);
  const st1 = {
    phase: 'playing',
    currentSeat: 1,
    players: [
      { id: 'h1', name: '甲', isBot: false },
      { id: 'h2', name: '乙', isBot: false },
      { id: 'bot:2', name: '机器人1', isBot: true },
    ],
    turn: { phase: 'roll' },
  };

  let updates = 0;
  const unsub = s.on('update', () => { updates += 1; });
  assert.equal(typeof unsub, 'function');

  s.worker.emitToMain({
    t: 'update',
    snapshot: baseSnapshot({
      renderCoreState: st1,
      mg: { id: 'sumo', index: 0, meta: { name: '相扑' }, snapshot: { t: 1 } },
    }),
  });
  assert.equal(updates, 1);
  assert.equal(s.state, st1);
  assert.equal(s.mg.id, 'sumo');
  assert.equal(s.mg.meta.name, '相扑');
  assert.deepEqual([...s.controlledIds()], ['h1', 'h2']);
  assert.equal(s.replay.length, 1);
  assert.equal(s.replay[0].label, 'epoch 0');

  // Same confirmedEpoch does not append a duplicate replay frame.
  s.worker.emitToMain({ t: 'update', snapshot: baseSnapshot({ renderCoreState: { ...st1 } }) });
  assert.equal(s.replay.length, 1);

  // act maps the current local human seat to its pid.
  assert.equal(s.act('roll'), true);
  let acts = s.worker.sent.filter((m) => m.t === 'act');
  assert.equal(acts.length, 1);
  assert.deepEqual(acts[acts.length - 1], { t: 'act', pid: 1, op: 'roll', payload: {} });

  // Bot seat cannot act in local hot-seat.
  s.worker.emitToMain({ t: 'update', snapshot: baseSnapshot({ renderCoreState: { ...st1, currentSeat: 2 } }) });
  assert.equal(s.act('roll'), false);
  assert.equal(s.worker.sent.filter((m) => m.t === 'act').length, 1);

  // useItem validation via ITEM_ORDER.
  s.worker.emitToMain({ t: 'update', snapshot: baseSnapshot({ renderCoreState: st1 }) });
  assert.equal(s.act('useItem', { itemId: 'not-a-real-item' }), false);
  assert.equal(s.act('useItem', { itemId: 'banana', targetId: 'h1' }), true);
  acts = s.worker.sent.filter((m) => m.t === 'act');
  assert.equal(acts[acts.length - 1].op, 'useItem');

  // mgResult shows once, dismissResult clears it without posting to Worker, and
  // repeated snapshots with the same result key stay dismissed.
  const res1 = {
    id: 'sumo', title: '相扑', icon: '🥊', ranking: ['h1', 'h2'],
    rewards: [], finished: false, winnerId: null, epoch: 0,
  };
  s.worker.emitToMain({ t: 'update', snapshot: baseSnapshot({ renderCoreState: st1, mgResult: res1 }) });
  assert.equal(s.mgResult, res1);
  const actCountBeforeDismiss = s.worker.sent.filter((m) => m.t === 'act').length;
  assert.equal(s.act('dismissResult'), true);
  assert.equal(s.mgResult, null);
  assert.equal(s.worker.sent.filter((m) => m.t === 'act').length, actCountBeforeDismiss);
  s.worker.emitToMain({ t: 'update', snapshot: baseSnapshot({ renderCoreState: st1, mgResult: { ...res1 } }) });
  assert.equal(s.mgResult, null);
  const res2 = { ...res1, epoch: 1, ranking: ['h2', 'h1'] };
  s.worker.emitToMain({ t: 'update', snapshot: baseSnapshot({ renderCoreState: st1, mgResult: res2 }) });
  assert.equal(s.mgResult, res2);

  // Events are forwarded to sfx listeners and worker toasts to toast listeners.
  const sfx = [];
  const toasts = [];
  s.on('sfx', (evs) => sfx.push(evs));
  s.on('toast', (txt) => toasts.push(txt));
  s.worker.emitToMain({ t: 'events', events: [{ type: 'roll', playerId: 'h2', dice: 5 }] });
  s.worker.emitToMain({ t: 'toast', text: '准备失败' });
  assert.equal(sfx.length, 1);
  assert.equal(sfx[0][0].type, 'roll');
  assert.deepEqual(toasts, ['准备失败']);

  // Local sessions ignore chain-bank notices (never send genesis context for unbound chains).
  await s.handleBankNotice({ subtype: 'activated', sessionIdHex: 'ab'.repeat(16) });
  await flush(5);
  assert.equal(s.worker.sent.some((m) => m.t === 'setGenesisContext'), false);
  assert.equal(s.worker.sent.some((m) => m.t === 'inChainEnvelope'), false);

  // Confirmed epoch advances append replay frames, capped by REPLAY_MAX_FRAMES.
  for (let e = 1; e <= REPLAY_MAX_FRAMES + 20; e += 1) {
    s.worker.emitToMain({
      t: 'update',
      snapshot: baseSnapshot({ renderCoreState: { ...st1, round: e, lastEventId: e }, confirmedEpoch: e, epoch: e + 1 }),
    });
  }
  assert.ok(s.replay.length <= REPLAY_MAX_FRAMES);
  assert.equal(s.replay[s.replay.length - 1].label, 'epoch ' + (REPLAY_MAX_FRAMES + 20));
  assert.equal(s.chainStatus.confirmedEpoch, REPLAY_MAX_FRAMES + 20);

  const debug = s.debugStats();
  assert.equal(debug.mode, 'local');
  assert.equal(debug.isChainNative, true);
  assert.equal(debug.phaseLabel, 'playing');
  assert.equal(debug.minerSlots.length, 4);
  assert.equal(debug.nonEmptyPayloadCounts.length, 2);
  assert.equal(s._localChainSeeds, null, 'local seeds are not retained on main-thread facade');

  s.destroy();
  assert.equal(s._localChainSeeds, null);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(s.worker.terminated, true);
  assert.equal(s.worker.sent.some((m) => m.t === 'destroy'), true);
  assert.equal(s.act('roll'), false);
  s.destroy(); // idempotent
});

test('mesh bridge forwards only chain envelopes, dedupes sendMany, and handles bind nudge', async () => {
  let subCb = null;
  const sends = [];
  const broadcasts = [];
  const mesh = {
    subscribe(cb) { subCb = cb; return () => { subCb = null; }; },
    sendTo(pid, msg) { sends.push({ pid, msg }); },
    sendBroadcast(msg) { broadcasts.push(msg); },
  };
  const api = {
    requests: [],
    async request(method, p, opts) {
      this.requests.push({ method, path: p, body: opts ? opts.body : undefined });
      return { ok: true };
    },
  };
  const s = new ChainPartySession({
    mode: 'guest',
    mesh,
    myPeerId: 'peerMe',
    peers: [{ peerId: 'peerMe', playerId: 'p_me', role: 'player' }, { peerId: 'peerA', playerId: 'p_a', role: 'player' }],
    api,
    playerId: 'p_me',
    playerSecret: 'guest-secret-abcdefghijklmnop',
    WorkerCtor: FakeWorker,
    storage: memoryStorage(),
    autoPrepare: false,
  });
  assert.equal(typeof subCb, 'function');
  const w = s.worker;

  const sid = 'aa'.repeat(16);
  subCb('message', { from: 'peerB', data: { __pc: 1, k: 'ptx', sid, payloadHex: '00' } });
  let envs = w.sent.filter((m) => m.t === 'inChainEnvelope');
  assert.equal(envs.length, 1);
  assert.equal(envs[0].fromPeerId, 'peerB');
  assert.equal(envs[0].data.k, 'ptx');

  // Non-chain game messages are not forwarded to the Chain Worker.
  subCb('message', { from: 'peerB', data: { k: 'state', core: {} } });
  assert.equal(w.sent.filter((m) => m.t === 'inChainEnvelope').length, 1);

  // Worker -> mesh routing dedupes and excludes self.
  w.emitToMain({ t: 'sendMany', toPeerIds: ['peerA', 'peerMe', 'peerA', 'peerB'], msg: { x: 1 } });
  assert.deepEqual(sends.map((x) => x.pid), ['peerA', 'peerB']);
  assert.equal(sends[0].msg.x, 1);
  w.emitToMain({ t: 'sendTo', toPeerId: 'peerMe', msg: { x: 2 } });
  assert.equal(sends.length, 2);
  w.emitToMain({ t: 'sendTo', toPeerId: 'peerA', msg: { x: 3 } });
  assert.equal(sends.length, 3);
  assert.equal(sends[2].msg.x, 3);

  // chainBindNudge triggers key binding (and is not forwarded as a chain envelope).
  const before = w.sent.filter((m) => m.t === 'inChainEnvelope').length;
  subCb('message', { from: 'peerB', data: { k: 'chainBindNudge' } });
  await flush(5);
  assert.equal(w.sent.filter((m) => m.t === 'inChainEnvelope').length, before);
  const reg = api.requests.filter((r) => r.path === '/api/chain/bank/register-key');
  assert.equal(reg.length, 1);
  assert.equal(reg[0].body.playerId, 'p_me');
  assert.equal(reg[0].body.playerSecret, 'guest-secret-abcdefghijklmnop');
  assert.equal(reg[0].body.chainPubkey, keyPairFromSeed(deriveChainSeedFromSecret('guest-secret-abcdefghijklmnop')).publicKeyHex);
  // Repeated nudge does not re-register (idempotent local cache).
  s.handleMessage('peerB', { k: 'chainBindNudge' });
  await flush(5);
  assert.equal(api.requests.filter((r) => r.path === '/api/chain/bank/register-key').length, 1);
  s.destroy();
  assert.equal(subCb, null);
});

test('online guest join submits fee/miner key, samples minigame input and activates genesis', async () => {
  const sid = 'cd'.repeat(16);
  const guestSecret = 'guest-secret-for-join-abcdefghij';
  const guestPub = keyPairFromSeed(deriveChainSeedFromSecret(guestSecret)).publicKeyHex;
  const minerSlots = [
    { id: 0, ownerPeerId: 'peerHost', isFallback: false, endpointKey: 'm:peerHost:s0' },
    { id: 1, ownerPeerId: 'peerGuest', isFallback: false, endpointKey: 'm:peerGuest:s1' },
    { id: 2, ownerPeerId: 'peerHost', isFallback: true, endpointKey: 'm:peerHost:local:2' },
    { id: 3, ownerPeerId: 'peerHost', isFallback: true, endpointKey: 'm:peerHost:local:3' },
  ];
  const pendingJson = {
    ok: true,
    sessionIdHex: sid,
    status: 'pending',
    session: { sessionIdHex: sid, status: 'pending', playerPool: '100', stakePerPlayer: '50', feeCreate: '10', expectedFeeNonces: [1, 2] },
    minerSlots,
    plan: {
      seatPlayerIds: ['p_host', 'p_guest'],
      roster: [
        { id: 'peerHost', name: '房主', isBot: false },
        { id: 'peerGuest', name: '客', isBot: false },
      ],
      params: { k: 4, wcMs: 100, wrMs: 60, maxView: 3, rewardPerEpoch: 10, commitReveal: true, turnBased: false },
      feePlan: [
        { pid: 0, pubkeyHex: 'aa'.repeat(32), kind: 0, amount: '60', nonce: 1, sessionIdHex: sid },
        { pid: 1, pubkeyHex: guestPub, kind: 1, amount: '50', nonce: 2, sessionIdHex: sid },
      ],
      feeSubmittedPids: [],
      feeRecords: [null, null],
    },
    continuePlanSummary: null,
  };
  const activeJson = {
    ...pendingJson,
    status: 'active',
    session: { ...pendingJson.session, status: 'active' },
    genesis: { sessionIdHex: sid, players: [], miners: [], initialStateHex: '00' },
    genesisHashHex: 'ef'.repeat(32),
    genesisPreimageHex: '12'.repeat(32),
  };
  let status = 'pending';
  const api = {
    requests: [],
    async request(method, p, opts) {
      const body = opts ? opts.body : undefined;
      this.requests.push({ method, path: p, body });
      if (method === 'POST' && p === '/api/chain/bank/register-key') return { ok: true, balance: '10000' };
      if (method === 'GET' && p === `/api/chain/bank/session/${sid}`) return status === 'active' ? activeJson : pendingJson;
      if (method === 'POST' && p === `/api/chain/bank/session/${sid}/submit-fee`) return { ok: true, submitted: true, activated: false };
      if (method === 'POST' && p === `/api/chain/bank/session/${sid}/miner-key`) return { ok: true, submitted: true, activated: false };
      return { ok: true };
    },
  };
  const s = new ChainPartySession({
    mode: 'guest',
    myPeerId: 'peerGuest',
    peers: [{ peerId: 'peerHost', playerId: 'p_host', role: 'player' }, { peerId: 'peerGuest', playerId: 'p_guest', role: 'player' }],
    api,
    playerId: 'p_guest',
    playerSecret: guestSecret,
    roomId: 'room-1',
    sessionIdHex: sid,
    autoPrepare: false,
    WorkerCtor: FakeWorker,
    storage: memoryStorage(),
  });
  await s.ready();
  await flush(5);
  const w = s.worker;

  const init = w.sent.find((m) => m.t === 'init');
  assert.ok(init);
  assert.equal(init.sessionKind, 'online');
  assert.deepEqual(init.myPids, [1]);
  assert.equal(init.myPeerId, 'peerGuest');
  assert.equal(init.bankSessionIdHex, sid);
  assert.equal(typeof init.myPlayerSeeds['1'], 'string');
  assert.equal(init.myPlayerSeeds['1'].length, 64);
  assert.deepEqual(init.memberPeerIds.sort(), ['peerGuest', 'peerHost']);
  assert.equal(init.params.k, 4);

  const assign = w.sent.find((m) => m.t === 'assignMiners');
  assert.ok(assign);
  assert.deepEqual(assign.slots.map((x) => x.id), [1]);
  assert.deepEqual(assign.slots.map((x) => x.endpointKey), ['m:peerGuest:s1']);
  assert.equal(assign.endpointMap['0'], 'm:peerHost:s0');
  assert.equal(assign.endpointOwners['m:peerGuest:s1'], 'peerGuest');
  assert.equal(assign.endpointOwners['m:peerHost:s0'], 'peerHost');
  assert.equal(s.chainStatus.playerPool, '100');
  assert.equal(s.chainStatus.independentMiners, 2);
  assert.equal(s.chainStatus.fallbackMiners, 2);

  const feeReq = api.requests.find((r) => r.path === `/api/chain/bank/session/${sid}/submit-fee`);
  assert.ok(feeReq, 'fee record submitted');
  assert.equal(feeReq.body.pid, 1);
  assert.match(feeReq.body.feeRecordHex, /^[0-9a-f]{218}$/);
  assert.ok(w.sent.some((m) => m.t === 'signFee' && m.pid === 1), 'facade delegates fee signing to Worker');
  const feeBytes = hexToBytes(feeReq.body.feeRecordHex);
  const feeDec = decodeFeeRecord(feeBytes);
  assert.equal(feeDec.kind, 1);
  assert.equal(feeDec.amount, 50n);
  assert.equal(feeDec.nonce, 2);
  assert.equal(bytesToHex(feeDec.pubkey), guestPub);
  assert.equal(verifyFeeRecord({ ...feeDec, bytes: feeBytes }, hexToBytes(sid), 1, verifyBytes), true);
  assert.equal(s._myChainSeed, null, 'main thread does not retain chain seed');
  assert.equal(s._myChainKey, null, 'main thread does not retain chain keypair');
  assert.equal(api.requests.filter((r) => r.path === '/api/chain/bank/register-key').length, 1);

  // Worker reports its local miner pubkey -> facade submits miner-key once.
  w.emitToMain({
    t: 'minerKeys',
    miners: [{ id: 1, pubkeyHex: '77'.repeat(32), endpointKey: 'm:peerGuest:s1', isFallback: false }],
  });
  await flush(5);
  const mkReqs = api.requests.filter((r) => r.path === `/api/chain/bank/session/${sid}/miner-key`);
  assert.equal(mkReqs.length, 1);
  assert.deepEqual(mkReqs[0].body, { minerId: 1, pubkeyHex: '77'.repeat(32) });
  w.emitToMain({ t: 'minerKeys', miners: [{ id: 1, pubkeyHex: '77'.repeat(32), endpointKey: 'm:peerGuest:s1', isFallback: false }] });
  await flush(5);
  assert.equal(api.requests.filter((r) => r.path === `/api/chain/bank/session/${sid}/miner-key`).length, 1);

  // Snapshot with minigame enables throttled input sampling to Worker.
  const state = {
    phase: 'playing',
    currentSeat: 0,
    players: [
      { id: 'peerHost', name: '房主', isBot: false },
      { id: 'peerGuest', name: '客', isBot: false },
    ],
    turn: { phase: 'minigame' },
  };
  w.emitToMain({
    t: 'update',
    snapshot: baseSnapshot({
      renderCoreState: state,
      mg: { id: 'sumo', index: 1, meta: { name: '相扑' }, snapshot: { t: 0 } },
      confirmedEpoch: 2,
      confirmedNonEmptyPayloadCounts: [1, 2],
      recentBlocks: [],
    }),
  });
  assert.deepEqual([...s.controlledIds()], ['peerGuest']);
  assert.equal(s.sendMgInput({ left: true, action: true }, 1000, false), true);
  const maskMsgs = () => w.sent.filter((m) => m.t === 'maskSample');
  const before = maskMsgs().length;
  assert.equal(s.sendMgInput({ left: false }, 1010, false), false);
  assert.equal(maskMsgs().length, before);
  assert.equal(s.sendMgInput({ right: true }, 1010, true), true);
  const lastMask = maskMsgs()[maskMsgs().length - 1];
  assert.equal(lastMask.pid, 1);
  assert.equal(lastMask.mask, 2);
  assert.ok(s.replay.some((f) => f.label === 'epoch 2'));
  assert.equal(s.debugStats().nonEmptyPayloadCounts[1], 2);

  // Spectator peer id is not controlled.
  w.emitToMain({
    t: 'update',
    snapshot: baseSnapshot({
      renderCoreState: { ...state, players: [{ id: 'peerHost', isBot: false }, { id: 'peerGuest', isBot: true }] },
    }),
  });
  assert.equal(s.controlledIds().size, 0);

  // Activated bank notice pulls genesis context once; duplicate notice does not repost.
  status = 'active';
  await s.handleBankNotice({ subtype: 'activated', sessionIdHex: sid });
  await flush(5);
  const ctxMsgs = w.sent.filter((m) => m.t === 'setGenesisContext');
  assert.equal(ctxMsgs.length, 1);
  assert.equal(ctxMsgs[0].genesisHashHex, 'ef'.repeat(32));
  assert.equal(ctxMsgs[0].genesisPreimageHex, '12'.repeat(32));
  await s.handleBankNotice({ subtype: 'activated', sessionIdHex: sid });
  await flush(5);
  assert.equal(w.sent.filter((m) => m.t === 'setGenesisContext').length, 1);

  // genesisStarted -> playing, settled notice -> done.
  w.emitToMain({ t: 'genesisStarted', sessionIdHex: sid, genesisHashHex: 'ef'.repeat(32) });
  assert.equal(s.phaseLabel, 'playing');
  await s.handleBankNotice({ subtype: 'settled', sessionIdHex: sid, result: 0 });
  assert.equal(s.phaseLabel, 'done');
  assert.equal(s.chainStatus.bankSettled, true);
  assert.equal(s.debugStats().bankSettled, true);
  s.destroy();
  assert.equal(s._myChainSeed, null);
  assert.equal(s._myChainKey, null);
  assert.equal(s.playerSecret, null, 'destroy clears cached playerSecret reference');
});

test('online fee signing refuses HTTP submission when Worker declines and toast surfaces reason', async () => {
  const sid = 'de'.repeat(16);
  const guestSecret = 'guest-secret-for-refuse-abcdefgh';
  const guestPub = keyPairFromSeed(deriveChainSeedFromSecret(guestSecret)).publicKeyHex;
  const pendingJson = {
    ok: true, sessionIdHex: sid, status: 'pending',
    session: { sessionIdHex: sid, status: 'pending', playerPool: '100', stakePerPlayer: '50', feeCreate: '10', expectedFeeNonces: [11, 22] },
    minerSlots: [],
    plan: {
      seatPlayerIds: ['p_host', 'p_guest'],
      params: { k: 4 },
      feePlan: [
        { pid: 0, pubkeyHex: 'aa'.repeat(32), kind: 0, amount: '60', nonce: 11, sessionIdHex: sid },
        { pid: 1, pubkeyHex: guestPub, kind: 1, amount: '50', nonce: 22, sessionIdHex: sid },
      ],
      feeSubmittedPids: [],
    },
  };
  const api = {
    requests: [],
    async request(method, p, opts) {
      this.requests.push({ method, path: p, body: opts ? opts.body : undefined });
      if (method === 'POST' && p === '/api/chain/bank/register-key') return { ok: true, balance: '10000' };
      if (method === 'GET' && p === `/api/chain/bank/session/${sid}`) return pendingJson;
      return { ok: true };
    },
  };
  const s = new ChainPartySession({
    mode: 'guest', myPeerId: 'peerGuest',
    peers: [{ peerId: 'peerHost', playerId: 'p_host' }, { peerId: 'peerGuest', playerId: 'p_guest' }],
    api, playerId: 'p_guest', playerSecret: guestSecret, roomId: 'r', sessionIdHex: sid,
    autoPrepare: false, WorkerCtor: FakeWorker, storage: memoryStorage(),
  });
  s.worker.feeSignReject = true;
  const toasts = [];
  s.on('toast', (t) => toasts.push(t));
  await s.ready();
  await flush(20);
  assert.equal(api.requests.filter((r) => r.path.endsWith('/submit-fee')).length, 0, 'refused fee is never posted to bank');
  assert.ok(toasts.some((t) => /费用|拒签/.test(t)), `refusal toast emitted: ${JSON.stringify(toasts)}`);
  assert.equal(s._feeSubmittingPid, null, 'in-flight fee flag cleared after refusal');
  s.destroy();
});
test('local settings merge localCfg.settings with explicit settings precedence and default fallback', () => {
  const s1 = new ChainPartySession({
    mode: 'local',
    localCfg: { humans: ['A'], bots: 1, settings: { boardId: 'space', trophiesToWin: 4, minigameEveryRounds: 2 } },
    settings: { trophiesToWin: 7 },
    WorkerCtor: FakeWorker,
    storage: memoryStorage(),
  });
  const start1 = s1.worker.sent.find((m) => m.t === 'startLocal');
  assert.deepEqual(start1.settings, { boardId: 'space', trophiesToWin: 7, minigameEveryRounds: 2 });
  s1.destroy();

  const s2 = new ChainPartySession({
    mode: 'local',
    localCfg: { humans: ['A'], bots: 1 },
    WorkerCtor: FakeWorker,
    storage: memoryStorage(),
  });
  const start2 = s2.worker.sent.find((m) => m.t === 'startLocal');
  assert.deepEqual(start2.settings, {});
  s2.destroy();
});

test('online minerSeeds persist per tab in sessionStorage across simulated reload and continue', async () => {
  const sid = 'ab'.repeat(16);
  const newSid = 'bc'.repeat(16);
  const minerSlots = [
    { id: 0, ownerPeerId: 'peerHost', isFallback: false, endpointKey: 'm:peerHost:s0' },
    { id: 1, ownerPeerId: 'peerGuest', isFallback: false, endpointKey: 'm:peerGuest:s1' },
    { id: 2, ownerPeerId: 'peerHost', isFallback: true, endpointKey: 'm:peerHost:f2' },
    { id: 3, ownerPeerId: 'peerGuest', isFallback: true, endpointKey: 'm:peerGuest:f3' },
  ];
  const contSlots = [
    { id: 0, ownerPeerId: 'peerHost', isFallback: false, endpointKey: 'm:peerHost:gen1:s0' },
    { id: 1, ownerPeerId: 'peerGuest', isFallback: false, endpointKey: 'm:peerGuest:gen1:s1' },
    { id: 2, ownerPeerId: 'peerHost', isFallback: true, endpointKey: 'm:peerHost:gen1:f2' },
    { id: 3, ownerPeerId: 'peerHost', isFallback: true, endpointKey: 'm:peerHost:gen1:f3' },
  ];
  const plan = {
    seatPlayerIds: ['p_host', 'p_guest'],
    params: { k: 4, wcMs: 100, wrMs: 60, maxView: 3, rewardPerEpoch: 10, commitReveal: true, turnBased: false },
    feePlan: [{ pid: 0, pubkeyHex: '11'.repeat(32), kind: 0, amount: '60', nonce: 7, sessionIdHex: sid }],
    feeSubmittedPids: [0],
    feeRecords: [null],
  };
  const sessionApiJson = (id, slots, extra = {}) => ({
    ok: true, sessionIdHex: id, status: 'pending',
    session: { sessionIdHex: id, status: 'pending', playerPool: '100', stakePerPlayer: '50', ...extra },
    minerSlots: slots, plan,
    continuePlanSummary: extra.continuePlanSummary || null,
  });
  const api = {
    requests: [],
    async request(method, p, opts) {
      this.requests.push({ method, path: p, body: opts ? opts.body : undefined });
      if (method === 'GET' && p === `/api/chain/bank/session/${newSid}`) {
        return sessionApiJson(newSid, contSlots, { status: 'active' });
      }
      if (method === 'GET' && p === `/api/chain/bank/session/${sid}`) return sessionApiJson(sid, minerSlots);
      return { ok: true };
    },
  };
  const tabStorage = memoryStorage();

  const s1 = new ChainPartySession({
    mode: 'host', myPeerId: 'peerHost', peers: [], api, playerId: 'p_host', playerSecret: 'host-secret-abcdefghijklmno',
    roomId: 'r1', sessionIdHex: sid, autoPrepare: false, WorkerCtor: FakeWorker, storage: memoryStorage(), sessionStorage: tabStorage,
  });
  await s1.ready();
  await flush(5);
  const a1 = s1.worker.sent.find((m) => m.t === 'assignMiners');
  assert.ok(a1 && a1.minerSeeds, 'assignMiners carries minerSeeds');
  assert.deepEqual(Object.keys(a1.minerSeeds).sort(), ['0', '2']);
  for (const v of Object.values(a1.minerSeeds)) assert.match(v, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(api.requests).includes(Object.values(a1.minerSeeds)[0]), false, 'miner seed never sent to HTTP API');

  // Prepare continuation stores the continuation miner seeds under endpointKey in tab sessionStorage.
  const contJson = {
    ...sessionApiJson(sid, minerSlots),
    continuePlanSummary: { continuationGen: 1, minerSlots: contSlots, submittedMinerIds: [], missingMinerIds: [0, 1, 2, 3] },
  };
  const origRequest = api.request.bind(api);
  api.request = async (method, p, opts) => {
    api.requests.push({ method, path: p, body: opts ? opts.body : undefined });
    if (method === 'GET' && p === `/api/chain/bank/session/${sid}`) return contJson;
    return origRequest(method, p, opts);
  };
  await s1.handleBankNotice({ subtype: 'continue-prepare', sessionIdHex: sid });
  await flush(5);
  const prepMsg = s1.worker.sent.find((m) => m.t === 'prepareContinue');
  assert.ok(prepMsg && prepMsg.minerSeeds, 'prepareContinue carries minerSeeds');
  assert.deepEqual(Object.keys(prepMsg.minerSeeds).sort(), ['0', '2', '3']);

  s1.destroy();
  api.request = origRequest;

  // Same tab reload -> exact same miner seeds for the same miner slots.
  const s2 = new ChainPartySession({
    mode: 'host', myPeerId: 'peerHost', peers: [], api, playerId: 'p_host', playerSecret: 'host-secret-abcdefghijklmno',
    roomId: 'r1', sessionIdHex: sid, autoPrepare: false, WorkerCtor: FakeWorker, storage: memoryStorage(), sessionStorage: tabStorage,
  });
  await s2.ready();
  await flush(5);
  const a2 = s2.worker.sent.find((m) => m.t === 'assignMiners');
  assert.deepEqual(a2.minerSeeds, a1.minerSeeds, 'reloaded tab recovers identical miner seeds');

  // Same tab joining the continued session recovers pre-registered continuation seeds by endpointKey.
  const s3 = new ChainPartySession({
    mode: 'host', myPeerId: 'peerHost', peers: [], api, playerId: 'p_host', playerSecret: 'host-secret-abcdefghijklmno',
    roomId: 'r1', sessionIdHex: newSid, autoPrepare: false, WorkerCtor: FakeWorker, storage: memoryStorage(), sessionStorage: tabStorage,
  });
  await s3.ready();
  await flush(5);
  const a3 = s3.worker.sent.find((m) => m.t === 'assignMiners');
  assert.deepEqual(a3.minerSeeds, prepMsg.minerSeeds, 'continued session rejoin reuses pre-registered miner seeds');
  s2.destroy();
  s3.destroy();

  // Different tab (fresh sessionStorage) -> fresh miner seeds.
  const s4 = new ChainPartySession({
    mode: 'host', myPeerId: 'peerHost', peers: [], api, playerId: 'p_host', playerSecret: 'host-secret-abcdefghijklmno',
    roomId: 'r1', sessionIdHex: sid, autoPrepare: false, WorkerCtor: FakeWorker, storage: memoryStorage(), sessionStorage: memoryStorage(),
  });
  await s4.ready();
  await flush(5);
  const a4 = s4.worker.sent.find((m) => m.t === 'assignMiners');
  assert.notDeepEqual(a4.minerSeeds, a1.minerSeeds, 'a different tab does not share miner seeds');
  s4.destroy();
});

function onlineSessionFixtureJson(sid, overrides = {}) {
  return {
    ok: true, sessionIdHex: sid, status: 'pending',
    session: { sessionIdHex: sid, status: 'pending', playerPool: '100', stakePerPlayer: '50', feeCreate: '10', expectedFeeNonces: [1, 2], ...overrides.session },
    minerSlots: [
      { id: 0, ownerPeerId: 'peerHost', isFallback: false, endpointKey: 'm:peerHost:s0' },
      { id: 1, ownerPeerId: 'peerGuest', isFallback: false, endpointKey: 'm:peerGuest:s1' },
      { id: 2, ownerPeerId: 'peerHost', isFallback: true, endpointKey: 'm:peerHost:f2' },
      { id: 3, ownerPeerId: 'peerHost', isFallback: true, endpointKey: 'm:peerHost:f3' },
    ],
    plan: {
      seatPlayerIds: ['p_host', 'p_guest'],
      roster: [{ id: 'peerHost', name: '房主', isBot: false }, { id: 'peerGuest', name: '客', isBot: false }],
      params: { k: 4, wcMs: 100, wrMs: 60, maxView: 3, rewardPerEpoch: 10, commitReveal: true, turnBased: false },
      feePlan: [
        { pid: 0, pubkeyHex: 'aa'.repeat(32), kind: 0, amount: '60', nonce: 1, sessionIdHex: sid },
        { pid: 1, pubkeyHex: overrides.guestPub || 'bb'.repeat(32), kind: 1, amount: '50', nonce: 2, sessionIdHex: sid },
      ],
      feeSubmittedPids: [], minerKeySubmittedIds: [], feeRecords: [null, null],
      ...(overrides.plan || {}),
    },
  };
}

test('fee precheck claims daily faucet when balance covers after top-up and signs via Worker', async () => {
  const sid = 'a1'.repeat(16);
  const guestSecret = 'guest-secret-faucet-pass-abcdef';
  const guestPub = keyPairFromSeed(deriveChainSeedFromSecret(guestSecret)).publicKeyHex;
  const baseJson = onlineSessionFixtureJson(sid, { guestPub });
  let balance = 30; // < 50 stake; faucet top-up brings to 530
  const api = {
    requests: [],
    async request(method, p, opts) {
      this.requests.push({ method, path: p, body: opts ? opts.body : undefined });
      if (method === 'POST' && p === '/api/chain/bank/register-key') return { ok: true, balance: String(balance) };
      if (method === 'GET' && p.startsWith('/api/chain/bank/account?playerId=')) return { ok: true, balance: String(balance) };
      if (method === 'POST' && p === '/api/chain/bank/faucet') { balance += 500; return { ok: true, balance: String(balance) }; }
      if (method === 'GET' && p === `/api/chain/bank/session/${sid}`) return baseJson;
      if (method === 'POST' && p.endsWith('/submit-fee')) return { ok: true, submitted: true, activated: false };
      return { ok: true };
    },
  };
  const s = new ChainPartySession({
    mode: 'guest', myPeerId: 'peerGuest', peers: [{ peerId: 'peerHost', playerId: 'p_host' }, { peerId: 'peerGuest', playerId: 'p_guest' }],
    api, playerId: 'p_guest', playerSecret: guestSecret, roomId: 'r', sessionIdHex: sid,
    autoPrepare: false, WorkerCtor: FakeWorker, storage: memoryStorage(), sessionStorage: memoryStorage(),
  });
  const aborts = [];
  s.on('abort', (r) => aborts.push(r));
  await s.ready();
  await flush(20);
  assert.equal(api.requests.filter((r) => r.path === '/api/chain/bank/faucet').length, 1, 'faucet claimed once');
  assert.equal(api.requests.filter((r) => r.path.endsWith('/submit-fee')).length, 1, 'fee submitted after faucet top-up');
  assert.deepEqual(aborts, [], 'no abort when faucet covers fee');
  assert.equal(s.chainStatus.feeSignedCount, 0);
  assert.equal(s.chainStatus.feeRequiredCount, 2);
  s.destroy();
});

test('fee precheck aborts to lobby with reason (host also cancels pending session) when faucet cannot cover', async () => {
  for (const mode of ['guest', 'host']) {
    const sid = (mode === 'guest' ? 'a2' : 'a3').repeat(16);
    const secret = `secret-${mode}-insufficient-abcdefgh`;
    const pub = keyPairFromSeed(deriveChainSeedFromSecret(secret)).publicKeyHex;
    const baseJson = onlineSessionFixtureJson(sid, { guestPub: mode === 'guest' ? pub : 'bb'.repeat(32) });
    const myPlayerId = mode === 'host' ? 'p_host' : 'p_guest';
    const myPub = mode === 'host' ? pub : undefined;
    const jsonWithHostPub = mode === 'host'
      ? { ...baseJson, plan: { ...baseJson.plan, feePlan: [{ ...baseJson.plan.feePlan[0], pubkeyHex: pub }, baseJson.plan.feePlan[1]] } }
      : baseJson;
    void myPub;
    const api = {
      requests: [],
      async request(method, p, opts) {
        this.requests.push({ method, path: p, body: opts ? opts.body : undefined });
        if (method === 'POST' && p === '/api/chain/bank/register-key') return { ok: true, balance: '30' };
        if (method === 'GET' && p.startsWith('/api/chain/bank/account?playerId=')) return { ok: true, balance: '30' };
        if (method === 'POST' && p === '/api/chain/bank/faucet') return { ok: true, duplicate: true, amount: '0', balance: '30' };
        if (method === 'GET' && p === `/api/chain/bank/session/${sid}`) return jsonWithHostPub;
        return { ok: true };
      },
    };
    const myPeerId = mode === 'host' ? 'peerHost' : 'peerGuest';
    const s = new ChainPartySession({
      mode, myPeerId, peers: [{ peerId: 'peerHost', playerId: 'p_host' }, { peerId: 'peerGuest', playerId: 'p_guest' }],
      api, playerId: myPlayerId, playerSecret: secret, roomId: 'r', sessionIdHex: sid,
      autoPrepare: false, WorkerCtor: FakeWorker, storage: memoryStorage(), sessionStorage: memoryStorage(),
    });
    const aborts = [];
    const toasts = [];
    s.on('abort', (r) => aborts.push(r));
    s.on('toast', (t) => toasts.push(t));
    await s.ready();
    await flush(20);
    assert.equal(api.requests.filter((r) => r.path.endsWith('/submit-fee')).length, 0, `${mode}: insufficient fee never submitted`);
    assert.equal(aborts.length, 1, `${mode}: one abort event emitted`);
    assert.match(aborts[0], /积分不足|余额不足/);
    assert.equal(s.phaseLabel, 'error');
    assert.ok(toasts.some((t) => /积分不足|余额不足/.test(t)));
    const cancels = api.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/cancel'));
    assert.equal(cancels.length, mode === 'host' ? 1 : 0, `${mode}: host cancels server pending session to avoid room lock`);
    s.destroy();
  }
});

test('submit-fee response INSUFFICIENT_BALANCE reason surfaces in status and toast', async () => {
  const sid = 'a4'.repeat(16);
  const guestSecret = 'guest-secret-reason-abcdefgh';
  const guestPub = keyPairFromSeed(deriveChainSeedFromSecret(guestSecret)).publicKeyHex;
  const baseJson = onlineSessionFixtureJson(sid, { guestPub });
  const api = {
    async request(method, p) {
      if (method === 'POST' && p === '/api/chain/bank/register-key') return { ok: true, balance: '10000' };
      if (method === 'GET' && p.startsWith('/api/chain/bank/account?playerId=')) return { ok: true, balance: '10000' };
      if (method === 'GET' && p === `/api/chain/bank/session/${sid}`) return baseJson;
      if (method === 'POST' && p.endsWith('/submit-fee')) return { ok: true, submitted: true, activated: false, ready: false, reason: 'INSUFFICIENT_BALANCE' };
      return { ok: true };
    },
  };
  const s = new ChainPartySession({
    mode: 'guest', myPeerId: 'peerGuest', peers: [{ peerId: 'peerGuest', playerId: 'p_guest' }, { peerId: 'peerHost', playerId: 'p_host' }],
    api, playerId: 'p_guest', playerSecret: guestSecret, roomId: 'r', sessionIdHex: sid,
    autoPrepare: false, WorkerCtor: FakeWorker, storage: memoryStorage(), sessionStorage: memoryStorage(),
  });
  const toasts = [];
  s.on('toast', (t) => toasts.push(t));
  await s.ready();
  await flush(20);
  assert.equal(s.chainStatus.prepareReason, 'INSUFFICIENT_BALANCE');
  assert.ok(toasts.some((t) => /INSUFFICIENT_BALANCE|积分不足|余额不足/.test(t)), `reason toast: ${JSON.stringify(toasts)}`);
  s.destroy();
});

test('spectator can submit settle requests and online act rejects bot or non-controlled seats', async () => {
  const sid = 'a5'.repeat(16);
  const api = {
    requests: [],
    async request(method, p, opts) {
      this.requests.push({ method, path: p, body: opts ? opts.body : undefined });
      if (method === 'POST' && p === '/api/chain/bank/register-key') return { ok: true, balance: '10000' };
      if (method === 'GET' && p === `/api/chain/bank/session/${sid}`) return onlineSessionFixtureJson(sid);
      return { ok: true };
    },
  };
  const s = new ChainPartySession({
    mode: 'guest', myPeerId: 'peerSpectator', peers: [{ peerId: 'peerHost', playerId: 'p_host' }, { peerId: 'peerGuest', playerId: 'p_guest' }],
    api, playerId: 'p_spec', playerSecret: 'spec-secret-abcdefghijklmnop', roomId: 'r', sessionIdHex: sid,
    autoPrepare: false, WorkerCtor: FakeWorker, storage: memoryStorage(), sessionStorage: memoryStorage(),
  });
  await s.ready();
  await flush(10);
  assert.deepEqual(s._myPids, [], 'spectator has no human seat pids');
  s._onWorkerMessage({ t: 'settleRequest', sessionIdHex: sid, payload: { endBlock: 'ab'.repeat(100), rewards: [], blocks: [] } });
  await flush(10);
  const settlePosts = api.requests.filter((r) => r.method === 'POST' && r.path === `/api/chain/bank/session/${sid}/settle`);
  assert.equal(settlePosts.length, 1, 'spectator page forwards settle POST to ChainBank');
  assert.ok(s.worker.sent.some((m) => m.t === 'settleResult' && m.ok === true), 'settleResult ok reported back to Worker');

  // Online act on a bot-takeover seat or mismatched seat id must be rejected.
  s.worker.emitToMain({
    t: 'update',
    snapshot: baseSnapshot({
      renderCoreState: {
        phase: 'playing', currentSeat: 0,
        players: [{ id: 'peerSpectator', name: '观战', isBot: true }, { id: 'peerHost', name: '房主', isBot: false }],
        turn: { phase: 'roll' },
      },
    }),
  });
  assert.equal(s.act('roll'), false, 'bot seat act rejected online');
  assert.equal(s.worker.sent.filter((m) => m.t === 'act').length, 0);
  s.destroy();
});

test('preparation progress tracks fee x/R and miner y/4 and polling refreshes it; settled notice aggregates settlementInfo', async () => {
  const sid = 'a6'.repeat(16);
  const guestSecret = 'guest-secret-settle-info-abcde';
  const guestPub = keyPairFromSeed(deriveChainSeedFromSecret(guestSecret)).publicKeyHex;
  let sessionJson = onlineSessionFixtureJson(sid, {
    guestPub,
    plan: { feeSubmittedPids: [0], minerKeySubmittedIds: [0, 1] },
  });
  sessionJson.plan.minerKeySubmittedIds = [0, 1];
  let settled = false;
  const api = {
    async request(method, p) {
      if (method === 'POST' && p === '/api/chain/bank/register-key') return { ok: true, balance: '10050' };
      if (method === 'GET' && p.startsWith('/api/chain/bank/account?playerId=')) return { ok: true, balance: '10000' };
      if (method === 'GET' && p === `/api/chain/bank/session/${sid}`) {
        if (!settled) return sessionJson;
        const activeBase = { ...onlineSessionFixtureJson(sid, { guestPub }), status: 'settled' };
        return {
          ...activeBase,
          session: {
            ...activeBase.session, status: 'settled', result: 0, winnerSeat: 1, feeCreate: '10',
            seatPubkeys: ['aa'.repeat(32), guestPub, null, null],
          },
          settlement: {
            platformFee: '10', result: 0, winnerSeat: 1,
            poolPayouts: [{ pubkey: guestPub, amount: '100' }],
            credits: [
              { minerId: 0, pubkey: 'c0'.repeat(32), epochs: 5, amount: '10' },
              { minerId: 1, pubkey: 'c1'.repeat(32), epochs: 3, amount: '6' },
            ],
          },
        };
      }
      if (method === 'GET' && p === '/api/chain/bank/my-account') return { ok: true, balance: settled ? '10090' : '10000' };
      if (method === 'POST' && p.endsWith('/submit-fee')) return { ok: true, submitted: true, activated: false };
      return { ok: true };
    },
  };
  const s = new ChainPartySession({
    mode: 'guest', myPeerId: 'peerGuest', peers: [{ peerId: 'peerHost', playerId: 'p_host' }, { peerId: 'peerGuest', playerId: 'p_guest' }],
    api, playerId: 'p_guest', playerSecret: guestSecret, roomId: 'r', sessionIdHex: sid,
    autoPrepare: false, WorkerCtor: FakeWorker, storage: memoryStorage(), sessionStorage: memoryStorage(),
  });
  await s.ready();
  await flush(10);
  assert.equal(s.chainStatus.feeSignedCount, 1);
  assert.equal(s.chainStatus.feeRequiredCount, 2);
  assert.equal(s.chainStatus.minerKeyCount, 2);
  assert.equal(s.chainStatus.minerKeyTotal, 4);

  // Poll while preparing updates progress from server.
  sessionJson = { ...sessionJson, plan: { ...sessionJson.plan, feeSubmittedPids: [0, 1], minerKeySubmittedIds: [0, 1, 2] } };
  let updates = 0;
  s.on('update', () => { updates += 1; });
  await s._pollPreparationProgress();
  assert.equal(s.chainStatus.feeSignedCount, 2);
  assert.equal(s.chainStatus.minerKeyCount, 3);
  assert.ok(updates >= 1, 'progress poll emits update');

  // Settled notice loads session/settlement + my-account and builds settlementInfo.
  settled = true;
  await s.handleBankNotice({
    subtype: 'settled', sessionIdHex: sid, result: 0, winnerSeat: 1,
    poolPayouts: [{ pubkey: guestPub, amount: '100' }], ladderRecorded: false, ladderSkipped: 'MIN_HUMANS',
  });
  assert.equal(s.phaseLabel, 'done');
  const info = s.settlementInfo;
  assert.ok(info, 'settlementInfo populated');
  assert.equal(info.platformFee, '10');
  assert.equal(info.ladderSkipped, 'MIN_HUMANS');
  assert.equal(info.ladderRecorded, false);
  assert.equal(info.humanPayouts.length, 2, 'one row per human seat');
  assert.equal(info.humanPayouts[1].amount, '100');
  assert.equal(info.humanPayouts[1].name, '客');
  assert.equal(info.minerRewards.length, 2);
  assert.equal(info.minerRewards[0].amount, '10');
  assert.equal(info.balanceAfter, '10090');
  assert.equal(info.balanceBefore, '10000', 'balance before fee debit captured at precheck');
  assert.equal(info.balanceDelta, '90');
  s.destroy();
});

test('shared chain-party-gate module is single source and home/lobby hold no duplicate private gate copy', async () => {
  const fs = await import('node:fs');
  const gate = await import('../public/js/game/chain-party-gate.js');
  assert.equal(typeof gate.chainPartyDefaultEnabled, 'function');
  for (const [search, storage, want] of [
    ['', null, true],
    ['?chain=1', null, false],
    ['?chain=1&duel=1', null, false],
    ['?chain=0', null, false],
    ['?fx=off', null, true],
    ['', memoryStorage({ pummel_chain_disabled: '1' }), false],
  ]) {
    assert.equal(gate.chainPartyDefaultEnabled({ search, storage }), want);
    assert.equal(shouldUseChainParty({ search, storage }), want, 'shouldUseChainParty delegates to the same gate semantics');
  }
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const rel of ['public/js/ui/home.js', 'public/js/ui/lobby.js']) {
    const src = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    assert.equal(src.includes('function chainPartyDefaultEnabled'), false, `${rel} must import the shared gate rather than defining a private copy`);
    assert.ok(src.includes('chain-party-gate.js'), `${rel} imports chain-party-gate.js`);
  }
});

test('facade caches last minerDebug across snapshots that omit it and exposes minerDebug in debugStats', () => {
  const s = new ChainPartySession({
    mode: 'local',
    localCfg: { humans: ['甲', '乙'], bots: 1, settings: {} },
    getInput: () => ({}),
    WorkerCtor: FakeWorker,
    storage: memoryStorage(),
    api: null,
  });
  s._handleWorkerUpdate(baseSnapshot({ minerDebug: [{ id: 0, phase: 2, view: 0 }], localMinerStarted: true, localMinerRuntimeCount: 4 }));
  s._handleWorkerUpdate(baseSnapshot({ localMinerStarted: true, localMinerRuntimeCount: 4 }));
  assert.deepEqual(s._snapshot.minerDebug, [{ id: 0, phase: 2, view: 0 }], 'snapshot without minerDebug keeps previous cached array');
  assert.deepEqual(s.debugStats().minerDebug, [{ id: 0, phase: 2, view: 0 }]);
  s.destroy();
});

const { partyInputMask: inputMaskForTest } = await import('/chain/party-input.js');

test('online ChainPartySession _sampleInputs samples myPids via getInput and skips null input (no mask:0 flood)', async () => {
  const inp = { left: true, action: true };
  let currentInput = inp;
  const s = new ChainPartySession({
    mode: 'guest',
    myPeerId: 'peerGuest',
    peers: [{ peerId: 'peerHost', playerId: 'p_host', role: 'player' }, { peerId: 'peerGuest', playerId: 'p_guest', role: 'player' }],
    api: { request: async () => ({ ok: true }) },
    sessionIdHex: 'ab'.repeat(16),
    getInput: () => currentInput,
    autoPrepare: false,
    WorkerCtor: FakeWorker,
    storage: memoryStorage(),
    sessionStorage: memoryStorage(),
  });
  await s.ready().catch(() => {});
  const w = s.worker;
  s._myPids = [1];
  w.sent.length = 0;
  s._sampleInputs();
  let masks = w.sent.filter((m) => m.t === 'maskSample');
  assert.equal(masks.length, 1, 'one online sample emitted per tick for myPids[0]');
  assert.equal(masks[0].pid, 1);
  assert.equal(masks[0].mask, inputMaskForTest(inp) & 31);
  assert.ok(masks[0].mask > 0, 'pressed keys produce non-zero mask');

  currentInput = null;
  w.sent.length = 0;
  s._sampleInputs();
  masks = w.sent.filter((m) => m.t === 'maskSample');
  assert.equal(masks.length, 0, 'null getInput result emits no maskSample (no zero-mask flood into maskRing)');
  s.destroy();
});

test('facade destroy lets Worker process destroy and self-close before fallback terminate', async () => {
  class OrderedWorker {
    constructor() {
      this.sent = [];
      this.onmessage = null;
      this.terminated = false;
      this.destroyHandled = false;
      this.terminatedBeforeDestroyHandled = false;
    }
    postMessage(m) {
      this.sent.push(m);
      if (m && m.t === 'destroy') {
        setTimeout(() => { this.destroyHandled = true; }, 5);
      }
    }
    terminate() {
      this.terminatedBeforeDestroyHandled = !this.destroyHandled;
      this.terminated = true;
    }
  }
  const s = new ChainPartySession({
    mode: 'local',
    localCfg: { humans: ['甲', '乙'], bots: 0, settings: {} },
    getInput: () => ({}),
    WorkerCtor: OrderedWorker,
    storage: memoryStorage(),
    sessionStorage: memoryStorage(),
    api: null,
  });
  const w = s.worker;
  s.destroy();
  assert.equal(w.terminated, false, 'terminate is deferred so async Worker destroy message can run first');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(w.destroyHandled, true, 'Worker handled destroy message');
  assert.equal(w.terminated, true, 'fallback terminate runs after destroy grace window');
  assert.equal(w.terminatedBeforeDestroyHandled, false, 'Worker zeroized seeds before termination');
});

test('miner seeds are reused on same-session reload but never shared across different sessionIds', () => {
  const st = memoryStorage();
  const sid1 = '11'.repeat(16);
  const sid2 = '22'.repeat(16);
  const slot = { id: 0, endpointKey: 'm:peerHost:peerHost:0' };
  const makeLocal = () => new ChainPartySession({
    mode: 'local', myPeerId: 'peerHost',
    localCfg: { humans: ['甲', '乙'], bots: 0, settings: {} },
    getInput: () => ({}), WorkerCtor: FakeWorker,
    storage: memoryStorage(), sessionStorage: st, api: null,
  });
  const sA = makeLocal();
  const seedsA = sA._getOrCreateMinerSeeds(sid1, [slot]);
  sA.destroy();
  const sB = makeLocal();
  const seedsReload = sB._getOrCreateMinerSeeds(sid1, [slot]);
  const seedsNextRound = sB._getOrCreateMinerSeeds(sid2, [slot]);
  sB.destroy();
  assert.equal(seedsReload['0'], seedsA['0'], 'same sessionId reload recovers identical miner seed');
  assert.notEqual(seedsNextRound['0'], seedsA['0'], 'different sessionId does not reuse prior session miner seed via endpointKey');
});

function makeStatusPollFixture(sid) {
  const pk0 = '11'.repeat(32);
  const pk1 = '22'.repeat(32);
  const baseJson = (status) => ({
    ok: true, sessionIdHex: sid, status,
    session: {
      sessionIdHex: sid, status, playerPool: '100', stakePerPlayer: '50', feeCreate: '10',
      seatPubkeys: [pk0, pk1], expectedFeeNonces: [1, 2], meta: { roomId: 'room-poll' },
    },
    minerSlots: [],
    plan: {
      seatPlayerIds: ['p_host', 'p_guest'], roster: [{ name: '房主' }, { name: '访客' }],
      feePlan: [
        { pid: 0, pubkeyHex: pk0, kind: 0, amount: '60', nonce: 1 },
        { pid: 1, pubkeyHex: pk1, kind: 1, amount: '50', nonce: 2 },
      ],
      feeSubmittedPids: [0, 1], feeRecords: ['x', 'y'], feeSignedCount: 2,
    },
    settlement: null,
  });
  const api = {
    requests: [],
    handler: null,
    async request(method, p, opts) {
      this.requests.push({ method, path: p, body: opts ? opts.body : undefined });
      if (this.handler) return this.handler(method, p, opts);
      return baseJson('pending');
    },
  };
  return { api, baseJson, pk0, pk1 };
}

test('status GET poll fallback catches settled without room broadcast and active without activated broadcast', async () => {
  const sid = 'cd'.repeat(16);
  const { api, baseJson, pk0 } = makeStatusPollFixture(sid);
  const s = new ChainPartySession({
    mode: 'guest', myPeerId: 'peerGuest',
    peers: [{ peerId: 'peerHost', playerId: 'p_host', role: 'player' }, { peerId: 'peerGuest', playerId: 'p_guest', role: 'player' }],
    api, playerId: 'p_guest', playerSecret: 'guest-secret-abcdefghijklmno', roomId: 'room-poll',
    sessionIdHex: sid, autoPrepare: false, WorkerCtor: FakeWorker,
    storage: memoryStorage(), sessionStorage: memoryStorage(),
  });
  await s.ready().catch(() => {});
  await flush(10);
  const w = s.worker;

  // 1. Missed 'activated' broadcast: session still preparing locally, server already active.
  s.phaseLabel = 'preparing';
  s.chainStatus.phaseLabel = 'preparing';
  s._genesisSentSid = null;
  s._activationPromise = null;
  const activeJson = { ...baseJson('active'), genesis: { sessionIdHex: sid, tag: 'g' }, genesisHashHex: 'ab'.repeat(32), genesisPreimageHex: 'cd'.repeat(64) };
  api.handler = (method, p) => (method === 'GET' && p.endsWith(`/session/${sid}`) ? activeJson : { ok: true });
  w.sent.length = 0;
  await s._pollPreparationProgress();
  await flush(10);
  assert.equal(w.sent.some((m) => m.t === 'setGenesisContext'), true, 'poll active fallback feeds genesis context to Worker');
  assert.equal(s._genesisSentSid, sid);

  // 2. Missed 'settled' broadcast: local playing, server already settled.
  s.phaseLabel = 'playing';
  s.chainStatus.phaseLabel = 'playing';
  s._bankSettled = false;
  s.chainStatus.bankSettled = false;
  s.settlementInfo = null;
  const settledJson = {
    ...baseJson('settled'),
    session: { ...baseJson('settled').session, status: 'settled' },
    settlement: { result: 0, winnerSeat: 0, poolPayouts: [{ pubkey: pk0, amount: '100' }], credits: [], platformFee: '10' },
    ladderRecorded: false,
    ladderSkipped: 'MIN_HUMANS',
  };
  api.handler = (method, p) => {
    if (method === 'GET' && p.endsWith(`/session/${sid}`)) return settledJson;
    if (method === 'GET' && p.endsWith('/my-account')) return { balance: '10040' };
    return { ok: true };
  };
  await s._pollPreparationProgress();
  await flush(10);
  assert.equal(s._bankSettled, true, 'poll settled fallback sets bankSettled');
  assert.equal(s.phaseLabel, 'done');
  assert.equal(s.chainStatus.phaseLabel, 'done');
  assert.ok(s.settlementInfo, 'poll settled fallback loads settlement detail');
  assert.equal(s.settlementInfo.ladderSkipped, 'MIN_HUMANS');
  s.destroy();
});

test('_loadSettlementInfo and _handleSettleRequest read real ladder outcome from GET/POST bodies without notice', async () => {
  const sid = 'ef'.repeat(16);
  const { api, baseJson, pk0 } = makeStatusPollFixture(sid);
  let ladRecorded = true;
  let ladSkipped = null;
  const makeSettled = () => ({
    ...baseJson('settled'),
    session: { ...baseJson('settled').session, status: 'settled' },
    settlement: { result: 0, winnerSeat: 0, poolPayouts: [{ pubkey: pk0, amount: '100' }], credits: [], platformFee: '10' },
    ladderRecorded: ladRecorded,
    ladderSkipped: ladSkipped,
  });
  api.handler = (method, p) => {
    if (method === 'GET' && p.endsWith(`/session/${sid}`)) return makeSettled();
    if (method === 'GET' && p.endsWith('/my-account')) return { balance: '10040' };
    if (method === 'POST' && p.endsWith('/settle')) {
      return { ok: true, duplicate: false, ...makeSettled(), result: 2, winnerSeat: 255, ladderRecorded: false, ladderSkipped: 'BOT_OR_DRAW' };
    }
    return { ok: true };
  };
  const s = new ChainPartySession({
    mode: 'guest', myPeerId: 'peerGuest',
    peers: [{ peerId: 'peerHost', playerId: 'p_host', role: 'player' }, { peerId: 'peerGuest', playerId: 'p_guest', role: 'player' }],
    api, playerId: 'p_guest', playerSecret: 'guest-secret-abcdefghijklmno', roomId: 'room-poll',
    sessionIdHex: sid, autoPrepare: false, WorkerCtor: FakeWorker,
    storage: memoryStorage(), sessionStorage: memoryStorage(),
  });
  await s.ready().catch(() => {});
  await flush(10);

  s.settlementInfo = null;
  await s._loadSettlementInfo(sid, null);
  assert.equal(s.settlementInfo.ladderRecorded, true, 'refresh with no notice reads ladderRecorded=true from GET json');
  assert.equal(s.settlementInfo.ladderSkipped, null);

  s.settlementInfo = null;
  ladRecorded = false;
  ladSkipped = 'MIN_MATCH_DURATION';
  await s._loadSettlementInfo(sid, null);
  assert.equal(s.settlementInfo.ladderRecorded, false);
  assert.equal(s.settlementInfo.ladderSkipped, 'MIN_MATCH_DURATION', 'refresh with no notice reads ladderSkipped from GET json');

  // POST /settle response body triggers settlement state directly even if room broadcast never arrives.
  ladRecorded = false;
  ladSkipped = 'BOT_OR_DRAW';
  s.phaseLabel = 'playing';
  s._bankSettled = false;
  s.settlementInfo = null;
  s._settleInFlight = false;
  s._handleSettleRequest({ sessionIdHex: sid, payload: { endBlock: '00' } });
  await flush(30);
  assert.equal(s._bankSettled, true, 'POST /settle success response marks bankSettled without waiting for room broadcast');
  assert.equal(s.phaseLabel, 'done');
  assert.equal(s.settlementInfo.ladderSkipped, 'BOT_OR_DRAW');
  s.destroy();
});

test('online/local act rejects board roll/useItem/shopBuy during minigame phase but allows selfHost', () => {
  const s = new ChainPartySession({
    mode: 'local', myPeerId: 'peerLocal',
    localCfg: { humans: ['甲', '乙'], bots: 0, settings: {} },
    getInput: () => ({}), WorkerCtor: FakeWorker,
    storage: memoryStorage(), sessionStorage: memoryStorage(), api: null,
  });
  s._localR = 2;
  const coreState = {
    phase: 'playing', currentSeat: 0, turn: { phase: 'minigame' },
    players: [{ id: 'h1', isBot: false }, { id: 'h2', isBot: false }],
  };
  s._snapshot = { renderCoreState: coreState };
  s._myPids = [0];
  const w = s.worker;
  w.sent.length = 0;
  assert.equal(s.act('roll'), false, 'roll during minigame rejected');
  assert.equal(s.act('useItem', { itemId: 'rocketDice' }), false, 'useItem during minigame rejected');
  assert.equal(s.act('shopBuy', { itemId: null }), false, 'shopBuy during minigame rejected');
  assert.equal(w.sent.filter((m) => m.t === 'act').length, 0, 'no board act messages posted to Worker during minigame');
  assert.equal(s.act('selfHost'), true, 'selfHost allowed during minigame');
  coreState.turn.phase = 'roll';
  assert.equal(s.act('roll'), true, 'roll allowed in board roll phase');
  s.destroy();
});

test('C2: buildChainPartySessionOptions pure factory wires getInput and per-mode fields without chain imports', async () => {
  const { buildChainPartySessionOptions: buildOpts } = await import('../public/js/game/chain-party-options.js');
  assert.throws(() => buildOpts({ mode: 'host' }), /getInput/, 'missing getInput throws fail-fast TypeError');
  assert.throws(() => buildOpts({ mode: 'local', getInput: null }), /getInput/, 'non-function getInput throws TypeError');

  const getInput = (scheme) => ({ scheme, left: true });
  const settings = { trophiesToWin: 2, boardId: 'town' };
  const hostOpts = buildOpts({
    mode: 'host', mesh: { id: 'm' }, myPeerId: 'pH', peers: [{ peerId: 'pH' }], botCount: 2, settings,
    getInput, api: { id: 'api' }, playerId: 'u1', playerSecret: 'sec', roomId: 'r1', autoPrepare: true,
  });
  assert.equal(hostOpts.mode, 'host');
  assert.equal(hostOpts.getInput, getInput);
  assert.equal(hostOpts.botCount, 2);
  assert.deepEqual(hostOpts.settings, settings);
  assert.notEqual(hostOpts.settings, settings, 'settings cloned so caller mutation does not alias');
  assert.equal(hostOpts.sessionIdHex, undefined, 'fresh initial host session omits sessionIdHex');
  assert.equal(hostOpts.autoPrepare, true);

  const resumeOpts = buildOpts({
    mode: 'guest', myPeerId: 'pG', sessionIdHex: 'ab'.repeat(16), getInput, autoPrepare: false,
  });
  assert.equal(resumeOpts.sessionIdHex, 'ab'.repeat(16));
  assert.equal(resumeOpts.autoPrepare, false);

  const localCfg = { humans: ['甲', '乙'], bots: 1, settings: { trophiesToWin: 3 } };
  const localOpts = buildOpts({ mode: 'local', localCfg, getInput });
  assert.equal(localOpts.mode, 'local');
  assert.deepEqual(localOpts.localCfg, localCfg);
  assert.notEqual(localOpts.localCfg, localCfg, 'localCfg cloned like previous home.js spread');
  assert.equal(localOpts.autoPrepare, true);
});

test('C3-characterization: _loadSettlementInfo field precedence preserved exactly', async () => {
  const sid = '12'.repeat(16);
  const pk0 = 'aa'.repeat(32);
  const pk1 = 'bb'.repeat(32);
  const noticePool = [{ pubkey: pk0, amount: '80' }];
  const stlPool = [{ pubkey: pk0, amount: '50' }, { pubkey: pk1, amount: '50' }];
  const apiJson = {
    session: {
      seatPubkeys: [pk0, pk1], feeCreate: '11', result: 2,
      poolPayouts: [{ pubkey: pk0, amount: '40' }],
      meta: { seatPubkeys: ['cc'.repeat(32)] },
    },
    settlement: {
      result: 0, winnerSeat: 1, poolPayouts: stlPool, platformFee: '0', credits: [],
      ladderRecorded: true, ladderSkipped: null,
    },
    plan: {
      seatPlayerIds: ['p0', 'p1'], roster: [{ name: '甲' }, { name: '乙' }],
      feePlan: [{ pubkeyHex: pk0 }, { pubkeyHex: pk1 }],
    },
    ladderRecorded: true,
    ladderSkipped: null,
  };
  const api = { async request(method, p) { return p.endsWith('/my-account') ? { balance: '200' } : apiJson; } };
  const s = new ChainPartySession({
    mode: 'guest', myPeerId: 'peerB', sessionIdHex: sid, api, playerSecret: 'secret-abcdefghijklmno',
    peers: [{ peerId: 'peerB', playerId: 'p1' }], autoPrepare: false, WorkerCtor: FakeWorker,
    storage: memoryStorage(), sessionStorage: memoryStorage(),
  });
  await s.ready().catch(() => {});
  await flush(5);
  s._balanceAtStart = '150';

  await s._loadSettlementInfo(sid, {
    result: 0, winnerSeat: 1, poolPayouts: noticePool, ladderRecorded: false, ladderSkipped: null,
  });
  const info1 = s.settlementInfo;
  assert.equal(info1.result, 0);
  assert.equal(info1.winnerSeat, 1);
  assert.deepEqual(info1.poolPayouts, [{ pubkey: pk0, amount: '80' }], 'non-empty notice poolPayouts wins over stl/sess');
  assert.equal(info1.humanPayouts.length, 2);
  assert.equal(info1.humanPayouts[0].name, '甲');
  assert.equal(info1.platformFee, '0', 'stl.platformFee "0" not skipped as falsy');
  assert.equal(info1.ladderRecorded, false, 'explicit notice ladderRecorded=false beats json true');
  assert.equal(info1.balanceBefore, '150');
  assert.equal(info1.balanceAfter, '200');
  assert.equal(info1.balanceDelta, '50');

  // notice empty poolPayouts -> stl pool; notice missing result -> stl.result; json null ladderSkipped -> prev ladderSkipped.
  s.settlementInfo.ladderSkipped = 'MIN_HUMANS';
  await s._loadSettlementInfo(sid, { poolPayouts: [] });
  const info2 = s.settlementInfo;
  assert.deepEqual(info2.poolPayouts, stlPool.map((p) => ({ pubkey: p.pubkey, amount: p.amount })));
  assert.equal(info2.result, 0, 'stl.result fallback');
  assert.equal(info2.ladderRecorded, true, 'json ladderRecorded fallback after prev true');
  s.destroy();
});
