import crypto from 'node:crypto';

export class RoomError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const SIGNAL_TYPES = new Set(['offer', 'answer', 'candidate', 'reset', 'relay', 'bye']);
export const ROOM_ID_RE = /^[A-Z0-9_-]{4,32}$/;
const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function normalizeRoomId(v) {
  return String(v || '').trim().toUpperCase();
}

function hashPassword(password, salt) {
  return crypto.createHash('sha256').update('p2p-room:' + salt + ':' + password).digest('hex');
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
      isHost: room.hostPeerId === p.peerId,
      joinedAt: p.joinedAt,
    }));
  }

  roomSummary(room) {
    return {
      id: room.id,
      name: room.name,
      phase: room.phase,
      peers: room.peers.size,
      maxPeers: room.maxPeers,
      full: room.peers.size >= room.maxPeers,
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
  }

  createRoom({ name, roomName, hostName, playerId, isPublic = true, password = '', maxPeers }) {
    if (this.rooms.size >= this.config.limits.maxRooms) {
      throw new RoomError(503, 'ROOM_LIMIT', 'server room capacity reached, try again later');
    }
    const maxP = Number.isInteger(maxPeers) ? maxPeers : this.config.limits.defaultMaxPeers;
    if (maxP < 2 || maxP > this.config.limits.maxPeersPerRoom) {
      throw new RoomError(400, 'INVALID_MAX_PEERS', `maxPeers must be 2-${this.config.limits.maxPeersPerRoom}`);
    }
    const now = this.now();
    const room = {
      id: this._newRoomId(),
      name: String(roomName || `${hostName}的房间`).slice(0, this.config.limits.roomNameMaxLen),
      isPublic: Boolean(isPublic),
      passwordHash: password ? hashPassword(password, 'salt') : null,
      maxPeers: maxP,
      createdAt: now,
      updatedAt: now,
      seq: 0,
      history: [],
      peers: new Map(),
      hostPeerId: null,
      phase: 'lobby',
      banned: new Map(),
    };
    this.rooms.set(room.id, room);
    const peer = this._addPeer(room, { name: hostName, playerId });
    room.hostPeerId = peer.peerId;
    return { room, peer };
  }

  _addPeer(room, { name, playerId }) {
    const now = this.now();
    const peer = {
      peerId: this._newPeerId(room),
      name: String(name).slice(0, this.config.limits.nameMaxLen),
      playerId: String(playerId).slice(0, 64),
      joinedAt: now,
      lastSeen: now,
      waiter: null,
    };
    room.peers.set(peer.peerId, peer);
    room.updatedAt = now;
    return peer;
  }

  joinRoom(roomId, { name, playerId, password = '' }) {
    const room = this.getRoom(roomId);
    if (!room) throw new RoomError(404, 'ROOM_NOT_FOUND', 'room not found');
    this._purgeBans(room);
    if (room.banned.has(playerId)) throw new RoomError(403, 'BANNED', 'you were kicked from this room');
    if (room.peers.size >= room.maxPeers) {
      throw new RoomError(409, 'ROOM_FULL', `room is full (${room.maxPeers}); a closed tab is cleaned up within ${Math.round(this.config.limits.peerStaleMs / 1000)}s`);
    }
    if (room.passwordHash && hashPassword(password || '', 'salt') !== room.passwordHash) {
      throw new RoomError(403, 'BAD_PASSWORD', 'wrong room password');
    }
    const peer = this._addPeer(room, { name, playerId });
    this.addMessage(room, peer.peerId, null, 'peer-joined', {
      peerId: peer.peerId, name: peer.name, playerId: peer.playerId, isHost: room.hostPeerId === peer.peerId,
    });
    return { room, peer };
  }

  addMessage(room, from, to, type, data) {
    room.seq += 1;
    const message = { seq: room.seq, from: from || null, to: to || null, type, data: data === undefined ? null : data, ts: this.now() };
    room.history.push(message);
    if (room.history.length > this.config.limits.maxHistory) room.history.shift();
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
    room.updatedAt = this.now();
    return peer;
  }

  _electHost(room) {
    let candidate = null;
    for (const p of room.peers.values()) {
      if (!candidate || p.joinedAt < candidate.joinedAt || (p.joinedAt === candidate.joinedAt && p.peerId < candidate.peerId)) candidate = p;
    }
    room.hostPeerId = candidate ? candidate.peerId : null;
    return room.hostPeerId;
  }

  _afterHostGone(room, oldHostId) {
    if (room.hostPeerId && room.peers.has(room.hostPeerId)) return;
    const newHost = this._electHost(room);
    if (newHost) this.addMessage(room, null, null, 'host-changed', { hostPeerId: newHost, oldHostPeerId: oldHostId });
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
    room.banned.set(target.playerId, this.now() + this.config.limits.banMs);
    this.addMessage(room, hostPeerId, targetPeerId, 'kicked', { peerId: targetPeerId });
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
    if (!room || !peer) throw new RoomError(404, 'PEER_GONE', 'room or peer not found, re-join required');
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
      json(res, 200, {
        ok: true,
        messages,
        peers: this.publicPeers(room),
        hostPeerId: room.hostPeerId,
        seq: room.seq,
        truncated,
      });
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
        this.rooms.delete(room.id);
      }
    }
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
    this.rooms.clear();
  }
}