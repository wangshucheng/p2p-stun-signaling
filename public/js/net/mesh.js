import { ApiError } from './api.js';

/**
 * Star-topology WebRTC mesh on top of the long-poll signaling server.
 *
 * - The room host is the hub. Every guest keeps one RTCPeerConnection + reliable
 *   ordered DataChannel to the host ("party"), created by an offer from the guest.
 * - When a DataChannel is not open yet (or ICE fails on restrictive networks),
 *   messages transparently fall back to `relay` signaling messages through the
 *   server, so the game never stalls even without TURN.
 * - Handles join/leave/kick/host-change notifications from the poll stream.
 */
export class PartyMesh {
  constructor({ api, peerId, hostPeerId = null, peers = [], onEvent = () => {}, forceRelay = false }) {
    this.api = api;
    this.peerId = peerId;
    this.hostPeerId = hostPeerId || null;
    this.peers = peers.map((p) => ({ ...p }));
    this.onEvent = onEvent;
    this.forceRelay = !!forceRelay;
    this.relayTx = 0;
    this.relayRx = 0;
    this.links = new Map();
    this.seq = 0;
    this.running = false;
    this._abort = null;
    this._icePromise = null;
    this._offerInFlight = new Set();
  }

  setSeq(seq) { this.seq = Number(seq) || 0; }

  start() {
    if (this.running) return;
    this.running = true;
    // Kick off the link / first offer immediately instead of waiting for the first long-poll to return.
    this._applyTopology(this.peers, this.hostPeerId);
    // A (re)started host may be a refreshed tab whose old peer connections are gone.
    // Tell guests to drop their stale links and renegotiate right away.
    if (!this.forceRelay && this.hostPeerId && this.hostPeerId === this.peerId && this.peers.some((p) => p.peerId !== this.peerId)) {
      this.api.signal({ type: 'reset', data: { reason: 'host-restarted' } }).catch(() => {});
    }
    this._loop();
  }

  stop() {
    this.running = false;
    if (this._abort) this._abort.abort();
    this._abort = null;
    for (const id of [...this.links.keys()]) this._dropLink(id);
  }

  async _rtcConfig() {
    if (!this._icePromise) {
      this._icePromise = this.api.ice()
        .then((r) => ({ iceServers: r.iceServers || [], hasTurn: !!r.hasTurn }))
        .catch(() => ({ iceServers: [], hasTurn: false }));
    }
    return this._icePromise;
  }

  async _loop() {
    while (this.running) {
      let ac = null;
      try {
        ac = new AbortController();
        this._abort = ac;
        const data = await this.api.poll(this.seq, 20000, ac.signal);
        if (!this.running) break;
        this.seq = data.seq;
        this._applyTopology(data.peers || [], data.hostPeerId || null);
        for (const msg of data.messages || []) this._dispatch(msg);
      } catch (err) {
        if (!this.running) break;
        if (err && err.name === 'AbortError') continue;
        if (err instanceof ApiError && (err.status === 401 || err.status === 404)) {
          this.running = false;
          this.onEvent('fatal', { err });
          break;
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }

  _applyTopology(peers, hostPeerId) {
    const prevHost = this.hostPeerId;
    this.peers = peers.map((p) => ({ ...p }));
    const hostChanged = hostPeerId !== this.hostPeerId;
    this.hostPeerId = hostPeerId;
    const ids = new Set(this.peers.map((p) => p.peerId));
    for (const id of [...this.links.keys()]) if (!ids.has(id)) this._dropLink(id);
    this.onEvent('peers', { peers: this.peers, hostPeerId: this.hostPeerId, hostChanged, prevHost });
    if (this.running && !this.forceRelay && this.hostPeerId && this.hostPeerId !== this.peerId) {
      if (!this.links.has(this.hostPeerId)) this._offerToHost();
    }
  }

  _dispatch(msg) {
    const { type, from, data } = msg;
    switch (type) {
      case 'peer-left':
        if (data && data.peerId) this._dropLink(data.peerId);
        break;
      case 'kicked':
        if (data && data.peerId === this.peerId) {
          this.onEvent('kicked', data);
        } else if (data && data.peerId) {
          this._dropLink(data.peerId);
        }
        break;
      case 'offer': this._onOffer(from, data); break;
      case 'answer': this._onAnswer(from, data); break;
      case 'candidate': this._onCandidate(from, data); break;
      case 'reset':
      case 'bye':
        this._dropLink(from);
        // The host restarted (e.g. page reload): guests immediately offer a fresh connection.
        if (type === 'reset' && !this.forceRelay && from === this.hostPeerId && this.peerId !== this.hostPeerId && this.running) {
          this._offerToHost();
        }
        break;
      case 'relay':
        this.relayRx += 1;
        this.onEvent('message', { from, data, via: 'relay' });
        break;
      default: break;
    }
  }

  /* ------------------------------ WebRTC ------------------------------ */

  _newLink(remoteId, cfg) {
    const pc = new RTCPeerConnection(cfg);
    const link = { remoteId, pc, dc: null, pending: [], open: false };
    pc.onicecandidate = (e) => {
      if (!e.candidate || !this.running) return;
      const cand = typeof e.candidate.toJSON === 'function' ? e.candidate.toJSON() : e.candidate;
      this.api.signal({ type: 'candidate', to: remoteId, data: cand }).catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        if (this.links.get(remoteId) === link) this._dropLink(remoteId);
      }
    };
    this.links.set(remoteId, link);
    return link;
  }

  _bindDc(link, dc) {
    link.dc = dc;
    dc.onopen = () => {
      link.open = true;
      this.onEvent('link', { peerId: link.remoteId, open: true });
    };
    dc.onclose = () => {
      link.open = false;
      this.onEvent('link', { peerId: link.remoteId, open: false });
    };
    dc.onmessage = (e) => {
      let data;
      try { data = JSON.parse(e.data); } catch { return; }
      this.onEvent('message', { from: link.remoteId, data, via: 'dc' });
    };
  }

  _dropLink(peerId) {
    const link = this.links.get(peerId);
    if (!link) return;
    this.links.delete(peerId);
    try {
      if (link.dc) { link.dc.onopen = null; link.dc.onclose = null; link.dc.onmessage = null; }
      link.pc.onicecandidate = null;
      link.pc.onconnectionstatechange = null;
      link.pc.ondatachannel = null;
      link.pc.close();
    } catch { /* ignore */ }
    if (link.open) this.onEvent('link', { peerId, open: false });
  }

  async _flushPending(link) {
    while (link.pending.length) {
      const cand = link.pending.shift();
      try { await link.pc.addIceCandidate(cand); } catch { /* ignore */ }
    }
  }

  async _offerToHost() {
    const hostId = this.hostPeerId;
    if (!hostId || hostId === this.peerId) return;
    if (this._offerInFlight.has(hostId)) return;
    this._offerInFlight.add(hostId);
    try {
      this._dropLink(hostId);
      const cfg = await this._rtcConfig();
      if (!this.running || this.hostPeerId !== hostId) return;
      const link = this._newLink(hostId, cfg);
      const dc = link.pc.createDataChannel('party', { ordered: true });
      this._bindDc(link, dc);
      const offer = await link.pc.createOffer();
      await link.pc.setLocalDescription(offer);
      await this.api.signal({ type: 'offer', to: hostId, data: { sdp: link.pc.localDescription } });
    } catch {
      /* relay fallback still works */
    } finally {
      this._offerInFlight.delete(hostId);
    }
  }

  async _onOffer(from, data) {
    if (!data || !data.sdp) return;
    try {
      this._dropLink(from);
      const cfg = await this._rtcConfig();
      const link = this._newLink(from, cfg);
      link.pc.ondatachannel = (e) => this._bindDc(link, e.channel);
      await link.pc.setRemoteDescription(data.sdp);
      await this._flushPending(link);
      const answer = await link.pc.createAnswer();
      await link.pc.setLocalDescription(answer);
      await this.api.signal({ type: 'answer', to: from, data: { sdp: link.pc.localDescription } });
    } catch { /* ignore */ }
  }

  async _onAnswer(from, data) {
    const link = this.links.get(from);
    if (!link || !data || !data.sdp) return;
    if (link.pc.signalingState !== 'have-local-offer') return;
    try {
      await link.pc.setRemoteDescription(data.sdp);
      await this._flushPending(link);
    } catch { /* ignore */ }
  }

  _onCandidate(from, data) {
    const link = this.links.get(from);
    if (!link || !data) return;
    if (link.pc.remoteDescription && link.pc.remoteDescription.type) {
      link.pc.addIceCandidate(data).catch(() => {});
    } else {
      link.pending.push(data);
    }
  }

  /* ------------------------------ sending ------------------------------ */

  isOpen(peerId) {
    const link = this.links.get(peerId);
    return !!(link && link.dc && link.dc.readyState === 'open');
  }

  /**
   * Sends to a single peer over DataChannel, falling back to signaling relay.
   * `forceRelay` skips the DataChannel (used to resend state to a peer whose old channel may be stale).
   */
  async sendTo(peerId, data, { forceRelay = false } = {}) {
    if (!peerId || peerId === this.peerId) return false;
    if (!this.forceRelay) {
      const link = this.links.get(peerId);
      if (!forceRelay && link && link.dc && link.dc.readyState === 'open') {
        try {
          link.dc.send(JSON.stringify(data));
          return true;
        } catch { /* fall through to relay */ }
      }
    }
    try {
      await this.api.signal({ type: 'relay', to: peerId, data });
      this.relayTx += 1;
      return false;
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.status === 404)) this._dropLink(peerId);
      return false;
    }
  }

  /** Lightweight diagnostics used by the browser E2E tests. */
  stats() {
    let open = 0;
    for (const link of this.links.values()) if (link.dc && link.dc.readyState === 'open') open += 1;
    return { forceRelay: this.forceRelay, links: this.links.size, open, relayTx: this.relayTx, relayRx: this.relayRx };
  }

  /** Sends to every other peer (host fans out per peer; guest goes to host). */
  sendBroadcast(data) {
    const targets = this.peers.map((p) => p.peerId).filter((id) => id !== this.peerId);
    if (this.hostPeerId && this.peerId !== this.hostPeerId) {
      if (targets.includes(this.hostPeerId)) this.sendTo(this.hostPeerId, data);
      return;
    }
    for (const id of targets) this.sendTo(id, data);
  }
}