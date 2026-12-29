import crypto from 'node:crypto';

export class RoomError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export const SIGNAL_TYPES = new Set(['offer', 'answer', 'candidate', 'reset', 'relay', 'bye']);
export const ROOM_ID_RE = /^[A-Z0-9_-]{4,32}$/;
const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function normalizeRoomId(v) {
  return String(v || '').trim().toUpperCase();
}

function hashPassword(password, salt) {
  return crypto.createHash('sha256').update('p2p-room:' + salt + ':' + password).digest();
}

/** Constant-time comparison for two hex digests / buffers of equal length. */
function digestEquals(a, b) {
  const ba = Buffer.isBuffer(a) ? a : Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.isBuffer(b) ? b : Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * Ban keys are namespaced so a room can ban a playerId, an identity cookie and (optionally) an IP.
 * `banByIp` accepts true/false or 'auto'; callers resolve 'auto' to a boolean before storing keys,
 * and pass the config object at join time so any stored `ip:` key is always enforced.
 */
export function banKeysFor({ playerId, cid, ip }, { banByIp = false } = {}) {
  const keys = [];
  if (playerId) keys.push('pid:' + playerId);
  if (cid) keys.push('cid:' + cid);
  if (banByIp && ip) keys.push('ip:' + ip);
  return keys;
}

/**
 * In-memory room + signaling state for a single-instance deployment.
 *
 * Each room holds up to `maxPeersPerRoom` (<= 8) peers, a bounded message history
 * with monotonically increasing sequence numbers, long-poll waiters, host election,
 * kick bans and an idle sweeper. All state is disposable across restarts.
 */
export class RoomManager {
  constructor(config, { now = () => Date.now(), logger = null } = {}) {
    this.config = config;
    this.now = now;
    this.logger = logger;
    this.rooms = new Map();
    /** @type {Map<string, number>} playerId -> number of online peers using it (O(1) isPlayerIdActive) */
    this.playerIdCounts = new Map();
    /** @type {Map<string, { failures: number[], strikes: number, backoffUntil: number, lastFailAt: number }>} roomId\0ip -> guard */
    this.passwordGuards = new Map();
  }

  _passwordGuardConfig() {
    const l = this.config.limits || {};
    return {
      windowMs: Number(l.passwordFailWindowMs ?? 10000),
      threshold: Math.max(1, Number(l.passwordFailThreshold ?? 5)),
      baseMs: Number(l.passwordBackoffMs ?? 30000),
      maxMs: Number(l.passwordBackoffMaxMs ?? 300000),
    };
  }

  _newPasswordGuard() {
    return { failures: [], strikes: 0, backoffUntil: 0, lastFailAt: 0 };
  }

  _passwordGuardKey(roomId, ip) {
    return roomId + '\0' + (ip || '');
  }

  _passwordBackoffRemaining(room, ip) {
    const now = this.now();
    const roomUntil = room.passwordGuard ? Number(room.passwordGuard.backoffUntil || 0) : 0;
    const ipGuard = this.passwordGuards.get(this._passwordGuardKey(room.id, ip));
    const ipUntil = ipGuard ? Number(ipGuard.backoffUntil || 0) : 0;
    const until = Math.max(roomUntil, ipUntil);
    return until > now ? until - now : 0;
  }

  _bumpPasswordGuard(g, now) {
    const { windowMs, threshold, baseMs, maxMs } = this._passwordGuardConfig();
    // Long quiet period fully resets escalation.
    if (g.lastFailAt && now - g.lastFailAt > Math.max(windowMs * 60, maxMs)) g.strikes = 0;
    if (g.backoffUntil && now >= g.backoffUntil) { g.backoffUntil = 0; g.failures = []; }
    g.lastFailAt = now;
    g.failures.push(now);
    while (g.failures.length && now - g.failures[0] > windowMs) g.failures.shift();
    if (g.failures.length >= threshold) {
      g.strikes = Math.min(g.strikes + 1, 10);
      const backoff = Math.min(maxMs, baseMs * (2 ** (g.strikes - 1)));
      g.backoffUntil = now + backoff;
      g.failures.length = 0;
    }
    return g.backoffUntil > now ? g.backoffUntil : 0;
  }

  _recordPasswordFailure(room, ip) {
    const now = this.now();
    if (!room.passwordGuard) room.passwordGuard = this._newPasswordGuard();
    let until = this._bumpPasswordGuard(room.passwordGuard, now);
    const key = this._passwordGuardKey(room.id, ip);
    let g = this.passwordGuards.get(key);
    if (!g) {
      if (this.passwordGuards.size >= 10000) this._prunePasswordGuards(now);
      if (this.passwordGuards.size >= 10000) {
        // Bound memory under a distributed attack: do not grow the per-IP map further.
        return until;
      }
      g = this._newPasswordGuard();
      this.passwordGuards.set(key, g);
    }
    until = Math.max(until, this._bumpPasswordGuard(g, now));
    return until;
  }

  _clearPasswordFailures(room, ip) {
    if (room.passwordGuard) room.passwordGuard = this._newPasswordGuard();
    this.passwordGuards.delete(this._passwordGuardKey(room.id, ip));
  }

  _prunePasswordGuards(now) {
    const { maxMs } = this._passwordGuardConfig();
    const idleMs = Math.max(60000, maxMs);
    for (const [key, g] of [...this.passwordGuards.entries()]) {
      const until = Number(g.backoffUntil || 0);
      if (until > now) continue;
      if (!g.lastFailAt || now - g.lastFailAt > idleMs) this.passwordGuards.delete(key);
    }
  }

  _passwordBackoffError(remainingMs) {
    const err = new RoomError(429, 'PASSWORD_BACKOFF', 'too many wrong password attempts, try again later', {
      retryAfterMs: remainingMs,
    });
    err.retryAfterMs = remainingMs;
    return err;
  }

  get size() {
    return this.rooms.size;
  }

  getRoom(roomId) {
    return this.rooms.get(normalizeRoomId(roomId)) || null;
  }

  getPeer(roomId, peerId) {
    const room = this.getRoom(roomId);
    return (room && room.peers.get(peerId)) || null;
  }

  publicPeers(room) {
    return [...room.peers.values()].map((p) => ({
      peerId: p.peerId,
      name: p.name,
      playerId: p.playerId,
      role: p.role || 'player',
      isHost: room.hostPeerId === p.peerId,
      joinedAt: p.joinedAt,
    }));
  }

  _roleCounts(room) {
    let players = 0;
    let spectators = 0;
    for (const p of room.peers.values()) {
      if (p.role === 'spectator') spectators += 1; else players += 1;
    }
    return { players, spectators };
  }

  roomSummary(room) {
    const counts = this._roleCounts(room);
    const maxSpectators = this.config.limits.maxSpectatorsPerRoom ?? 4;
    return {
      id: room.id,
      name: room.name,
      phase: room.phase,
      peers: counts.players,
      spectators: counts.spectators,
      totalPeers: room.peers.size,
      maxPeers: room.maxPeers,
      maxSpectators,
      full: counts.players >= room.maxPeers,
      spectatorFull: counts.spectators >= maxSpectators,
      hasPassword: Boolean(room.passwordHash),
      createdAt: room.createdAt,
      updatedAt: room.updatedAt,
    };
  }

  _newRoomId() {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      let id = '';
      const bytes = crypto.randomBytes(6);
      for (let i = 0; i < 6; i += 1) id += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
      if (!this.rooms.has(id)) return id;
    }
    throw new RoomError(503, 'ROOM_ID_EXHAUSTED', 'could not allocate a room id');
  }

  _newPeerId(room) {
    for (;;) {
      const id = 'p' + crypto.randomBytes(4).toString('hex');
      if (!room.peers.has(id)) return id;
    }
  }

  _purgeBans(room) {
    const now = this.now();
    for (const [playerId, until] of room.banned) if (until <= now) room.banned.delete(playerId);
    for (const [peerId, until] of room.kicked) if (until <= now) room.kicked.delete(peerId);
  }

  createRoom({ name, roomName, hostName, playerId, isPublic = true, password = '', maxPeers, cid = null, ip = null, registered = false }) {
    if (this.rooms.size >= this.config.limits.maxRooms) {
      throw new RoomError(503, 'ROOM_LIMIT', 'server room capacity reached, try again later');
    }
    // Abuse-control quotas follow the global rateLimit switch (P2P_RATE_LIMIT=false turns them off
    // together with the token buckets, e.g. for tests/benchmarks).
    const quotasOn = !this.config.rateLimit || this.config.rateLimit.enabled !== false;
    if (quotasOn) {
      const maxRoomsPerIp = Number(this.config.limits.maxRoomsPerIp ?? 0);
      if (maxRoomsPerIp > 0 && ip) {
        let held = 0;
        for (const r of this.rooms.values()) if (r.creatorIp === ip) held += 1;
        if (held >= maxRoomsPerIp) {
          throw new RoomError(429, 'ROOM_QUOTA', `at most ${maxRoomsPerIp} active rooms can be hosted per address; close an existing room first`);
        }
      }
      const anonQuota = Number(this.config.limits.anonymousRoomQuota ?? 0);
      if (anonQuota > 0 && registered !== true) {
        let anonRooms = 0;
        for (const r of this.rooms.values()) if (r.creatorRegistered !== true) anonRooms += 1;
        if (anonRooms >= anonQuota) {
          throw new RoomError(503, 'ROOM_LIMIT', 'anonymous room pool is full, try again later');
        }
      }
    }
    const maxP = Number.isInteger(maxPeers) ? maxPeers : this.config.limits.defaultMaxPeers;
    if (maxP < 2 || maxP > this.config.limits.maxPeersPerRoom) {
      throw new RoomError(400, 'INVALID_MAX_PEERS', `maxPeers must be 2-${this.config.limits.maxPeersPerRoom}`);
    }
    const now = this.now();
    const passwordSalt = crypto.randomBytes(16).toString('hex');
    const room = {
      id: this._newRoomId(),
      name: String(roomName || `${hostName}的房间`).slice(0, this.config.limits.roomNameMaxLen),
      isPublic: Boolean(isPublic),
      passwordSalt,
      passwordHash: password ? hashPassword(password, passwordSalt) : null,
      maxPeers: maxP,
      createdAt: now,
      updatedAt: now,
      // Last time a ladder result was settled for this room (pacing anchor for ladder.minMatchMs).
      lastLadderAt: 0,
      seq: 0,
      history: [],
      historyBytes: 0,
      peers: new Map(),
      hostPeerId: null,
      phase: 'lobby',
      banned: new Map(),
      // Short-lived tombstones for kicked peers: their next poll must learn *why* it
      // lost the seat (403 KICKED) instead of a bare "peer gone" 404.
      kicked: new Map(),
      // Last authoritative snapshot uploaded by the current host (memory only, cleared when
      // the host leaves/times out). Lets a reloading host recover without trusting a single guest.
      checkpoint: null,
      creatorIp: ip || null,
      creatorRegistered: registered === true,
      passwordGuard: password ? this._newPasswordGuard() : null,
    };
    this.rooms.set(room.id, room);
    const peer = this._addPeer(room, { name: hostName, playerId, cid, ip, registered });
    room.hostPeerId = peer.peerId;
    return { room, peer };
  }

  _addPeer(room, { name, playerId, role = 'player', cid = null, ip = null, registered = false }) {
    const now = this.now();
    const peer = {
      peerId: this._newPeerId(room),
      name: String(name).slice(0, this.config.limits.nameMaxLen),
      playerId: String(playerId).slice(0, 64),
      role: role === 'spectator' ? 'spectator' : 'player',
      cid: cid || null,
      ip: ip || null,
      // true when the peer joined with a playerSecret-verified registered identity (miner-subsidy eligibility).
      registered: registered === true,
      joinedAt: now,
      lastSeen: now,
      waiter: null,
    };
    room.peers.set(peer.peerId, peer);
    this.playerIdCounts.set(peer.playerId, (this.playerIdCounts.get(peer.playerId) || 0) + 1);
    room.updatedAt = now;
    return peer;
  }

  joinRoom(roomId, { name, playerId, password = '', spectator = false, ip = null, cid = null, registered = false }) {
    const room = this.getRoom(roomId);
    if (!room) throw new RoomError(404, 'ROOM_NOT_FOUND', 'room not found');
    this._purgeBans(room);
    if (room.passwordHash) {
      const remaining = this._passwordBackoffRemaining(room, ip);
      if (remaining > 0) throw this._passwordBackoffError(remaining);
    }
    for (const key of banKeysFor({ playerId, cid, ip }, this.config.limits)) {
      if (room.banned.has(key)) throw new RoomError(403, 'BANNED', 'you were kicked from this room');
    }
    const counts = this._roleCounts(room);
    let role = 'player';
    if (spectator) {
      const maxSpec = this.config.limits.maxSpectatorsPerRoom ?? 4;
      if (counts.spectators >= maxSpec) {
        throw new RoomError(409, 'SPECTATORS_FULL', `spectator slots are full (${maxSpec})`);
      }
      role = 'spectator';
    } else if (counts.players >= room.maxPeers) {
      throw new RoomError(409, 'ROOM_FULL', `room is full (${room.maxPeers}); a closed tab is cleaned up within ${Math.round(this.config.limits.peerStaleMs / 1000)}s`);
    }
    if (room.passwordHash && !digestEquals(hashPassword(password || '', room.passwordSalt), room.passwordHash)) {
      const until = this._recordPasswordFailure(room, ip);
      const nowMs = this.now();
      if (until > nowMs) throw this._passwordBackoffError(until - nowMs);
      throw new RoomError(403, 'BAD_PASSWORD', 'wrong room password');
    }
    if (room.passwordHash) this._clearPasswordFailures(room, ip);
    const peer = this._addPeer(room, { name, playerId, role, cid, ip, registered });
    this.addMessage(room, peer.peerId, null, 'peer-joined', {
      peerId: peer.peerId, name: peer.name, playerId: peer.playerId, role: peer.role, isHost: room.hostPeerId === peer.peerId,
    });
    return { room, peer };
  }

  addMessage(room, from, to, type, data) {
    room.seq += 1;
    const message = { seq: room.seq, from: from || null, to: to || null, type, data: data === undefined ? null : data, ts: this.now() };
    const messageJson = JSON.stringify(message);
    // Pre-serialize once per message; poll responses splice this exact JSON instead of re-stringifying history.
    Object.defineProperty(message, '__json', { value: messageJson, enumerable: false, writable: false, configurable: false });
    const bytes = Buffer.byteLength(messageJson, 'utf8');
    room.history.push(message);
    room.historyBytes = (room.historyBytes || 0) + bytes;
    const maxBytes = this.config.limits.maxHistoryBytes ?? 2 * 1024 * 1024;
    while (room.history.length > 1 && (room.history.length > this.config.limits.maxHistory || room.historyBytes > maxBytes)) {
      const removed = room.history.shift();
      room.historyBytes -= Buffer.byteLength(removed.__json || JSON.stringify(removed), 'utf8');
    }
    if (room.historyBytes < 0) room.historyBytes = 0;
    room.updatedAt = this.now();
    for (const peer of room.peers.values()) this._wake(peer);
    return message;
  }

  signal(room, from, type, to, data) {
    if (room.peers.size === 0) throw new RoomError(404, 'PEER_GONE', 'room is empty');
    if (!SIGNAL_TYPES.has(type)) throw new RoomError(400, 'INVALID_TYPE', 'unsupported signal type');
    if (to) {
      if (to === from) throw new RoomError(400, 'INVALID_TARGET', 'cannot signal yourself');
      if (!room.peers.has(to)) throw new RoomError(409, 'PEER_NOT_FOUND', 'target peer is no longer in the room');
    }
    const message = this.addMessage(room, from, to || null, type, data);
    return message;
  }

  _wake(peer) {
    const w = peer.waiter;
    if (!w) return;
    peer.waiter = null;
    clearTimeout(w.timer);
    w.reply();
  }

  _dropPeer(room, peerId) {
    const peer = room.peers.get(peerId);
    if (!peer) return null;
    if (peer.waiter) {
      clearTimeout(peer.waiter.timer);
      peer.waiter = null;
    }
    room.peers.delete(peerId);
    const left = (this.playerIdCounts.get(peer.playerId) || 0) - 1;
    if (left > 0) this.playerIdCounts.set(peer.playerId, left);
    else this.playerIdCounts.delete(peer.playerId);
    room.updatedAt = this.now();
    return peer;
  }

  _electHost(room) {
    let candidate = null;
    let spectatorCandidate = null;
    for (const p of room.peers.values()) {
      if (p.role === 'spectator') {
        if (!spectatorCandidate || p.joinedAt < spectatorCandidate.joinedAt || (p.joinedAt === spectatorCandidate.joinedAt && p.peerId < spectatorCandidate.peerId)) spectatorCandidate = p;
        continue;
      }
      if (!candidate || p.joinedAt < candidate.joinedAt || (p.joinedAt === candidate.joinedAt && p.peerId < candidate.peerId)) candidate = p;
    }
    const winner = candidate || spectatorCandidate;
    room.hostPeerId = winner ? winner.peerId : null;
    return room.hostPeerId;
  }

  _afterHostGone(room, oldHostId) {
    if (room.hostPeerId && room.peers.has(room.hostPeerId)) return;
    // A checkpoint belongs to the departed host session; the new host uploads its own.
    room.checkpoint = null;
    const newHost = this._electHost(room);
    if (newHost) this.addMessage(room, null, null, 'host-changed', { hostPeerId: newHost, oldHostPeerId: oldHostId });
  }

  /** Store the host's latest authoritative state (host-only; bounded by limits.maxCheckpointBytes). */
  saveCheckpoint(roomId, hostPeerId, state) {
    const room = this.getRoom(roomId);
    if (!room) throw new RoomError(404, 'ROOM_NOT_FOUND', 'room not found');
    if (room.hostPeerId !== hostPeerId) throw new RoomError(403, 'NOT_HOST', 'only the host can save a checkpoint');
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw new RoomError(400, 'BAD_STATE', 'checkpoint state must be an object');
    const bytes = Buffer.byteLength(JSON.stringify(state), 'utf8');
    const limit = this.config.limits.maxCheckpointBytes ?? 49152;
    if (bytes > limit) throw new RoomError(413, 'CHECKPOINT_TOO_LARGE', `checkpoint too large (${bytes} > ${limit} bytes)`);
    const now = this.now();
    room.checkpoint = {
      state,
      savedAt: now,
      hostPeerId,
      lastEventId: Number.isInteger(state.lastEventId) ? state.lastEventId : 0,
    };
    room.updatedAt = now;
    return { bytes, savedAt: now, lastEventId: room.checkpoint.lastEventId };
  }

  /** Host-only read of the latest checkpoint (null when none was saved for this host session). */
  getCheckpoint(roomId, hostPeerId) {
    const room = this.getRoom(roomId);
    if (!room) throw new RoomError(404, 'ROOM_NOT_FOUND', 'room not found');
    if (room.hostPeerId !== hostPeerId) throw new RoomError(403, 'NOT_HOST', 'only the host can read the checkpoint');
    return room.checkpoint || null;
  }

  leave(roomId, peerId, reason = 'left') {
    const room = this.getRoom(roomId);
    if (!room) return;
    const peer = room.peers.get(peerId);
    if (!peer) return;
    const wasHost = room.hostPeerId === peerId;
    // Wake the leaving peer's own pending poll first so it can observe the leave message.
    this.addMessage(room, peerId, null, 'peer-left', { peerId, name: peer.name, playerId: peer.playerId, reason });
    this._dropPeer(room, peerId);
    if (wasHost) this._afterHostGone(room, peerId);
    if (room.peers.size === 0) this.rooms.delete(room.id);
  }

  kick(roomId, hostPeerId, targetPeerId) {
    const room = this.getRoom(roomId);
    if (!room) throw new RoomError(404, 'ROOM_NOT_FOUND', 'room not found');
    if (room.hostPeerId !== hostPeerId) throw new RoomError(403, 'NOT_HOST', 'only the host can kick players');
    if (targetPeerId === hostPeerId) throw new RoomError(400, 'INVALID_TARGET', 'host cannot kick self');
    const target = room.peers.get(targetPeerId);
    if (!target) throw new RoomError(404, 'PEER_NOT_FOUND', 'target peer not found');
    const until = this.now() + this.config.limits.banMs;
    // Ban by the TARGET's identifiers captured at join time (never the kicker's IP).
    // banByIp: true = always add the target IP; 'auto' = add it only when no other current
    // room member shares that IP (so a shared NAT is never caught in a single player's kick);
    // false = playerId + signed cookie only.
    const mode = this.config.limits.banByIp;
    let banIp = mode === true;
    if (mode === 'auto') {
      banIp = Boolean(target.ip) && ![...room.peers.values()].some((p) => p.peerId !== targetPeerId && p.ip && p.ip === target.ip);
    }
    for (const key of banKeysFor({ playerId: target.playerId, cid: target.cid, ip: target.ip }, { banByIp: banIp })) room.banned.set(key, until);
    this.addMessage(room, hostPeerId, targetPeerId, 'kicked', { peerId: targetPeerId });
    room.kicked.set(targetPeerId, this.now() + 60_000);
    this._dropPeer(room, targetPeerId);
    this.addMessage(room, null, null, 'peer-left', { peerId: targetPeerId, name: target.name, playerId: target.playerId, reason: 'kicked' });
  }

  updateRoom(roomId, hostPeerId, patch) {
    const room = this.getRoom(roomId);
    if (!room) throw new RoomError(404, 'ROOM_NOT_FOUND', 'room not found');
    if (room.hostPeerId !== hostPeerId) throw new RoomError(403, 'NOT_HOST', 'only the host can update the room');
    if (patch.name !== undefined) room.name = String(patch.name).slice(0, this.config.limits.roomNameMaxLen);
    if (patch.isPublic !== undefined) room.isPublic = Boolean(patch.isPublic);
    if (patch.phase !== undefined && ['lobby', 'playing'].includes(patch.phase)) room.phase = patch.phase;
    room.updatedAt = this.now();
    return room;
  }

  poll(roomId, peerId, { since, hasSince, wait }, res, json) {
    const room = this.getRoom(roomId);
    const peer = room && room.peers.get(peerId);
    if (!room || !peer) {
      // A kicked peer polls one last time before the client notices; tell it the truth.
      const kickedUntil = room ? room.kicked.get(peerId) : 0;
      if (kickedUntil && kickedUntil > this.now()) throw new RoomError(403, 'KICKED', 'you were removed from the room by the host');
      throw new RoomError(404, 'PEER_GONE', 'room or peer not found, re-join required');
    }
    const cursor = hasSince && Number.isFinite(since) && since >= 0 ? Math.floor(since) : room.seq;
    const waitMs = Math.min(Math.max(Number(wait) || 0, 0), this.config.limits.maxWaitMs);
    const now = this.now();
    peer.lastSeen = now;
    room.updatedAt = now;

    // A peer should only have one poll in flight; finish the previous one cleanly
    // instead of leaving its HTTP response dangling.
    if (peer.waiter) this._wake(peer);

    const matches = (m) => m.seq > cursor && m.from !== peerId && (!m.to || m.to === peerId);
    const reply = () => {
      if (res.writableEnded || res.destroyed) return;
      if (peer.waiter && peer.waiter.reply === reply) {
        clearTimeout(peer.waiter.timer);
        peer.waiter = null;
      }
      const messages = room.history.filter(matches);
      const oldest = room.history.length ? room.history[0].seq : room.seq + 1;
      const truncated = cursor > 0 && oldest > cursor + 1;
      const messagesJson = messages.map((m) => m.__json || JSON.stringify(m)).join(',');
      const peersJson = JSON.stringify(this.publicPeers(room));
      const body = `{"ok":true,"messages":[${messagesJson}],"peers":${peersJson},"hostPeerId":${JSON.stringify(room.hostPeerId)},"seq":${room.seq},"truncated":${truncated ? 'true' : 'false'}}`;
      json(res, 200, { rawJson: body });
    };

    if (waitMs === 0 || room.history.some(matches)) {
      reply();
      return;
    }
    const waiter = { reply, timer: null };
    waiter.timer = setTimeout(() => {
      if (peer.waiter === waiter) peer.waiter = null;
      reply();
    }, waitMs);
    peer.waiter = waiter;
    res.on('close', () => {
      if (peer.waiter === waiter) {
        clearTimeout(waiter.timer);
        peer.waiter = null;
      }
    });
  }

  listRooms() {
    const items = [];
    for (const room of this.rooms.values()) {
      if (!room.isPublic) continue;
      items.push(this.roomSummary(room));
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt);
    return items.slice(0, this.config.limits.maxRoomsListed);
  }

  /**
   * True when `playerId` is currently seated (player or spectator) in any live room. Used to
   * refuse legacy-claim requests for an id that is in use right now (otherwise anyone who saw
   * the id in a public room view could register it and lock the real player out).
   */
  isPlayerIdActive(playerId) {
    return (this.playerIdCounts.get(playerId) || 0) > 0;
  }

  /** Aggregate, non-identifying counters for /api/health. */
  stats() {
    let peers = 0;
    let players = 0;
    let spectators = 0;
    let waiters = 0;
    let historyMessages = 0;
    let historyBytes = 0;
    let checkpoints = 0;
    for (const room of this.rooms.values()) {
      if (room.checkpoint) checkpoints += 1;
      for (const p of room.peers.values()) {
        peers += 1;
        if (p.role === 'spectator') spectators += 1; else players += 1;
        if (p.waiter) waiters += 1;
      }
      historyMessages += room.history.length;
      historyBytes += room.historyBytes || 0;
    }
    return { rooms: this.rooms.size, peers, players, spectators, waiters, historyMessages, historyBytes, checkpoints };
  }

  sweep() {
    const now = this.now();
    const staleMs = this.config.limits.peerStaleMs;
    for (const room of [...this.rooms.values()]) {
      let hostGone = false;
      for (const peer of [...room.peers.values()]) {
        if (now - peer.lastSeen > staleMs) {
          if (this.logger) this.logger.debug(`evict stale peer ${peer.peerId} in room ${room.id}`);
          this.addMessage(room, peer.peerId, null, 'peer-left', { peerId: peer.peerId, name: peer.name, playerId: peer.playerId, reason: 'timeout' });
          this._dropPeer(room, peer.peerId);
          if (room.hostPeerId === peer.peerId) hostGone = true;
        }
      }
      if (hostGone) this._afterHostGone(room, room.hostPeerId);
      if (room.peers.size === 0 && now - room.updatedAt > this.config.limits.roomIdleMs) {
        const prefix = room.id + '\0';
        for (const key of [...this.passwordGuards.keys()]) if (key.startsWith(prefix)) this.passwordGuards.delete(key);
        this.rooms.delete(room.id);
      }
    }
    this._prunePasswordGuards(now);
  }

  startSweeper() {
    if (this._sweeper) return;
    this._sweeper = setInterval(() => this.sweep(), this.config.limits.sweepIntervalMs);
    if (this._sweeper.unref) this._sweeper.unref();
  }

  close() {
    if (this._sweeper) { clearInterval(this._sweeper); this._sweeper = null; }
    for (const room of this.rooms.values()) {
      for (const peer of room.peers.values()) {
        if (peer.waiter) { clearTimeout(peer.waiter.timer); peer.waiter = null; }
      }
    }
    this.playerIdCounts.clear();
    this.rooms.clear();
  }
}