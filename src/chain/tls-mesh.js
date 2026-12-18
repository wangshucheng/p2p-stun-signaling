/**
 * Node-only TLS 1.3 reliable-stream mesh.
 *
 * Zero dependencies: built on `node:tls` and `node:crypto`. Each peer link is a
 * mutually authenticated TLS 1.3 connection carrying length-prefixed JSON
 * envelopes (4-byte big-endian length + UTF-8 JSON). The stream provides
 * ordered, reliable, integrity-protected delivery equivalent to a QUIC
 * bidirectional byte stream for the chain layer, without implementing QUIC
 * itself (no 0-RTT, multiplexed streams, datagrams or connection migration).
 *
 * Authentication:
 * - Every node presents a certificate signed by the configured CA.
 * - The TLS server requires a client certificate (`requestCert` +
 *   `rejectUnauthorized`) and maps the client certificate fingerprint to a
 *   configured peerId; unknown or mismatched certificates are rejected.
 * - The TLS client verifies the server certificate against the CA and checks
 *   its fingerprint equals the configured certificate for that peerId.
 * - Only TLSv1.3 is negotiated.
 *
 * Reconnection:
 * - Outbound `peers` entries reconnect automatically with jittered bounded
 *   exponential backoff (`reconnectMinMs`..`reconnectMaxMs`).
 * - On every open/close it emits `link` events `{peerId, open, via:'tls'}`
 *   compatible with `PartyMesh` and `MeshChainTransport`, so `MinerRuntime`
 *   automatically sends `SYNC_REQ` / retries finality after a reconnect.
 * - Callers should configure one dial direction per peer pair (for example
 *   `planTlsDialPeers`: lexicographically smaller id dials larger id) to avoid
 *   duplicate TCP/TLS connections; a duplicate incoming link is rejected while
 *   an existing link is registered.
 */
import tls from 'node:tls';
import crypto from 'node:crypto';

export const TLS_MESH_MIN_VERSION = 'TLSv1.3';
export const TLS_MESH_FRAME_HEADER_BYTES = 4;
export const DEFAULT_TLS_MAX_FRAME_BYTES = 512 * 1024;
export const DEFAULT_TLS_MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
export const DEFAULT_TLS_CONNECT_TIMEOUT_MS = 5000;
export const DEFAULT_TLS_HANDSHAKE_TIMEOUT_MS = 5000;
export const DEFAULT_TLS_RECONNECT_MIN_MS = 200;
export const DEFAULT_TLS_RECONNECT_MAX_MS = 5000;
export const DEFAULT_TLS_RECONNECT_JITTER = 0.2;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty string`);
}

function assertFiniteAtLeast(value, label, min) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    throw new RangeError(`${label} must be a finite number >= ${min}`);
  }
}

function assertPositiveInt(value, label) {
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`${label} must be an integer >= 1`);
}

function normalizeFingerprint(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/:/g, '').toUpperCase();
}

/** SHA-256 certificate fingerprint (hex without colons, uppercase). */
export function certificateFingerprint(pem) {
  if (typeof pem !== 'string' || pem.length === 0) throw new TypeError('certificate PEM must be a non-empty string');
  let cert;
  try {
    cert = new crypto.X509Certificate(pem);
  } catch {
    throw new TypeError('invalid certificate PEM');
  }
  return normalizeFingerprint(cert.fingerprint256);
}

/**
 * Deterministic one-direction dial policy for a full mesh: the peer with the
 * lexicographically smaller id dials the larger id. Configure only the returned
 * peers in `TlsMesh.peers`; every node still accepts inbound links from peers
 * listed in `peerCerts`.
 */
export function planTlsDialPeers(localPeerId, peerIds) {
  assertNonEmptyString(localPeerId, 'localPeerId');
  if (!Array.isArray(peerIds)) throw new TypeError('peerIds must be an array');
  const unique = new Set();
  for (const id of peerIds) {
    assertNonEmptyString(id, 'peerIds entry');
    unique.add(id);
  }
  return [...unique].filter((id) => id !== localPeerId && localPeerId < id).sort();
}

export class TlsMesh {
  constructor({
    peerId,
    cert,
    key,
    ca,
    peerCerts = {},
    peers = {},
    listen = null,
    connectTimeoutMs = DEFAULT_TLS_CONNECT_TIMEOUT_MS,
    handshakeTimeoutMs = DEFAULT_TLS_HANDSHAKE_TIMEOUT_MS,
    reconnect = true,
    reconnectMinMs = DEFAULT_TLS_RECONNECT_MIN_MS,
    reconnectMaxMs = DEFAULT_TLS_RECONNECT_MAX_MS,
    reconnectJitter = DEFAULT_TLS_RECONNECT_JITTER,
    maxFrameBytes = DEFAULT_TLS_MAX_FRAME_BYTES,
    maxBufferedBytes = DEFAULT_TLS_MAX_BUFFERED_BYTES,
    random = Math.random,
    onEvent = null,
  } = {}) {
    assertNonEmptyString(peerId, 'peerId');
    assertNonEmptyString(cert, 'cert');
    assertNonEmptyString(key, 'key');
    if (typeof ca !== 'string' && !Array.isArray(ca)) throw new TypeError('ca must be a PEM string or an array of PEM strings');
    if (typeof ca === 'string') assertNonEmptyString(ca, 'ca');
    else if (ca.length === 0 || ca.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
      throw new TypeError('ca must be a PEM string or a non-empty array of PEM strings');
    }
    if (!isPlainObject(peerCerts)) throw new TypeError('peerCerts must be an object mapping peerId to certificate PEM');
    if (!isPlainObject(peers)) throw new TypeError('peers must be an object mapping peerId to {host, port, servername?}');
    if (onEvent !== null && typeof onEvent !== 'function') throw new TypeError('onEvent must be a function or null');
    assertFiniteAtLeast(connectTimeoutMs, 'connectTimeoutMs', 1);
    assertFiniteAtLeast(handshakeTimeoutMs, 'handshakeTimeoutMs', 1);
    if (typeof reconnect !== 'boolean') throw new TypeError('reconnect must be a boolean');
    assertFiniteAtLeast(reconnectMinMs, 'reconnectMinMs', 0);
    assertFiniteAtLeast(reconnectMaxMs, 'reconnectMaxMs', reconnectMinMs);
    assertFiniteAtLeast(reconnectJitter, 'reconnectJitter', 0);
    if (reconnectJitter > 1) throw new RangeError('reconnectJitter must be <= 1');
    assertPositiveInt(maxFrameBytes, 'maxFrameBytes');
    assertPositiveInt(maxBufferedBytes, 'maxBufferedBytes');
    if (typeof random !== 'function') throw new TypeError('random must be a function');

    // Validate our own cert/key pair can at least be parsed before binding sockets.
    try { new crypto.X509Certificate(cert); } catch { throw new TypeError('cert is not a valid PEM certificate'); }

    const peerFingerprints = new Map();
    const fingerprintPeers = new Map();
    for (const [remoteId, pem] of Object.entries(peerCerts)) {
      assertNonEmptyString(remoteId, 'peerCerts key');
      if (remoteId === peerId) throw new Error('peerCerts must not contain the local peerId');
      const fingerprint = certificateFingerprint(pem);
      if (fingerprintPeers.has(fingerprint)) throw new Error(`duplicate certificate fingerprint for ${fingerprintPeers.get(fingerprint)} and ${remoteId}`);
      peerFingerprints.set(remoteId, fingerprint);
      fingerprintPeers.set(fingerprint, remoteId);
    }

    const normalizedPeers = new Map();
    for (const [remoteId, target] of Object.entries(peers)) {
      if (!peerFingerprints.has(remoteId)) throw new Error(`peers entry ${remoteId} has no peerCerts certificate`);
      if (!isPlainObject(target)) throw new TypeError(`peers entry ${remoteId} must be an object`);
      assertNonEmptyString(target.host, `peers[${remoteId}].host`);
      if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) {
        throw new RangeError(`peers[${remoteId}].port must be an integer in 1..65535`);
      }
      if (target.servername !== undefined) assertNonEmptyString(target.servername, `peers[${remoteId}].servername`);
      normalizedPeers.set(remoteId, {
        host: target.host,
        port: target.port,
        servername: target.servername || target.host,
      });
    }

    let listenConfig = null;
    if (listen !== null && listen !== undefined) {
      if (!isPlainObject(listen)) throw new TypeError('listen must be an object or null');
      const host = listen.host === undefined ? '127.0.0.1' : listen.host;
      assertNonEmptyString(host, 'listen.host');
      const port = listen.port === undefined ? 0 : listen.port;
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new RangeError('listen.port must be an integer in 0..65535');
      }
      listenConfig = { host, port };
    }

    this.peerId = peerId;
    this.hostPeerId = null;
    this.reconnect = reconnect;
    this.reconnectMinMs = reconnectMinMs;
    this.reconnectMaxMs = reconnectMaxMs;
    this.reconnectJitter = reconnectJitter;
    this.maxFrameBytes = maxFrameBytes;
    this.maxBufferedBytes = maxBufferedBytes;
    this.connectTimeoutMs = connectTimeoutMs;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this._cert = cert;
    this._key = key;
    this._ca = ca;
    this._random = random;
    this._onEvent = onEvent;
    this._listenConfig = listenConfig;
    this._peerFingerprints = peerFingerprints;
    this._fingerprintPeers = fingerprintPeers;
    this._peers = normalizedPeers;
    this._listeners = new Set();
    this._links = new Map();
    this._sockets = new Set();
    this._dialers = new Map();
    this._server = null;
    this._listening = null;
    this.running = false;
    this._stats = {
      linksOpened: 0,
      inboundConnections: 0,
      outboundConnections: 0,
      messagesSent: 0,
      messagesReceived: 0,
      framesSent: 0,
      framesReceived: 0,
      bytesSent: 0,
      bytesReceived: 0,
      connectAttempts: 0,
      connectFailures: 0,
      connectTimeouts: 0,
      reconnectScheduled: 0,
      reconnectLastDelayMs: null,
      reconnects: 0,
      disconnects: 0,
      handshakeFailures: 0,
      authFailures: 0,
      duplicateLinks: 0,
      protocolErrors: 0,
      parseErrors: 0,
      oversizedFrames: 0,
      backpressureRejects: 0,
      sendErrors: 0,
      socketErrors: 0,
      serverErrors: 0,
      unknownTargets: 0,
      listenerErrors: 0,
      lastError: null,
    };

    for (const remoteId of normalizedPeers.keys()) {
      this._dialers.set(remoteId, {
        peerId: remoteId,
        target: normalizedPeers.get(remoteId),
        timer: null,
        current: null,
        socket: null,
        connecting: false,
        failures: 0,
        reconnectAttempts: 0,
        everConnected: false,
      });
    }
  }

  subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    this._listeners.add(listener);
    return () => { this._listeners.delete(listener); };
  }

  _emit(type, payload) {
    if (typeof this._onEvent === 'function') {
      try { this._onEvent(type, payload); } catch { this._stats.listenerErrors += 1; }
    }
    for (const listener of [...this._listeners]) {
      try { listener(type, payload); } catch { this._stats.listenerErrors += 1; }
    }
  }

  _reconnectDelayMs(attemptIndex) {
    const base = Math.min(this.reconnectMaxMs, this.reconnectMinMs * (2 ** Math.min(Math.max(0, attemptIndex), 30)));
    const raw = Number(this._random());
    const normalized = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
    const jitter = (normalized * 2 - 1) * this.reconnectJitter;
    return Math.max(0, Math.min(this.reconnectMaxMs, Math.round(base * (1 + jitter))));
  }

  address() {
    return this._listening ? { ...this._listening } : null;
  }

  isOpen(peerId) {
    const link = this._links.get(peerId);
    return !!(link && !link.closed && !link.socket.destroyed);
  }

  async start() {
    if (this.running) return this.address();
    this.running = true;
    if (this._listenConfig) {
      const server = tls.createServer({
        key: this._key,
        cert: this._cert,
        ca: this._ca,
        requestCert: true,
        rejectUnauthorized: true,
        minVersion: TLS_MESH_MIN_VERSION,
        maxVersion: TLS_MESH_MIN_VERSION,
        handshakeTimeout: this.handshakeTimeoutMs,
      }, (socket) => this._handleInbound(socket));
      server.on('tlsClientError', (err) => {
        this._stats.handshakeFailures += 1;
        this._stats.lastError = errorMessage(err);
      });
      server.on('error', (err) => {
        this._stats.serverErrors += 1;
        this._stats.lastError = errorMessage(err);
      });
      this._server = server;
      try {
        await new Promise((resolve, reject) => {
          const onError = (err) => {
            server.removeListener('listening', onListening);
            reject(err);
          };
          const onListening = () => {
            server.removeListener('error', onError);
            resolve();
          };
          server.once('error', onError);
          server.once('listening', onListening);
          server.listen(this._listenConfig.port, this._listenConfig.host);
        });
      } catch (err) {
        this.running = false;
        this._server = null;
        throw err;
      }
      const addr = server.address();
      this._listening = {
        host: addr && typeof addr === 'object' ? addr.address : this._listenConfig.host,
        port: addr && typeof addr === 'object' ? addr.port : this._listenConfig.port,
      };
    }
    for (const remoteId of this._dialers.keys()) this._dialPeer(remoteId);
    return this.address();
  }

  async stop() {
    if (!this.running && !this._server) return;
    this.running = false;
    for (const dialer of this._dialers.values()) {
      if (dialer.timer) clearTimeout(dialer.timer);
      dialer.timer = null;
      dialer.connecting = false;
      if (dialer.current) {
        dialer.current.finished = true;
        if (dialer.current.timer) clearTimeout(dialer.current.timer);
      }
      dialer.current = null;
      dialer.socket = null;
    }
    const server = this._server;
    this._server = null;
    this._listening = null;
    for (const link of [...this._links.values()]) this._closeLink(link, 'stop');
    for (const socket of [...this._sockets]) {
      try { socket.destroy(); } catch { /* ignore */ }
    }
    this._sockets.clear();
    if (server) {
      await new Promise((resolve) => {
        try {
          server.close(() => resolve());
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        } catch {
          resolve();
        }
      });
    }
  }

  _handleInbound(socket) {
    this._sockets.add(socket);
    socket.once('close', () => { this._sockets.delete(socket); });
    socket.on('error', (err) => {
      this._stats.socketErrors += 1;
      this._stats.lastError = errorMessage(err);
    });
    if (!this.running) {
      socket.destroy();
      return;
    }
    const cert = socket.getPeerCertificate(true);
    const fingerprint = cert && cert.fingerprint256 ? normalizeFingerprint(cert.fingerprint256) : '';
    const remoteId = this._fingerprintPeers.get(fingerprint) || null;
    if (socket.authorized !== true || socket.getProtocol() !== TLS_MESH_MIN_VERSION || !remoteId) {
      this._stats.authFailures += 1;
      socket.destroy();
      return;
    }
    if (this._links.has(remoteId)) {
      this._stats.duplicateLinks += 1;
      socket.destroy();
      return;
    }
    this._attachSocket(socket, remoteId, 'inbound');
  }

  _scheduleDial(peerId, reason) {
    const dialer = this._dialers.get(peerId);
    if (!dialer || !this.running) return;
    dialer.failures += 1;
    this._stats.lastError = reason || this._stats.lastError;
    if (!this.reconnect || dialer.timer) return;
    const delay = this._reconnectDelayMs(Math.max(0, dialer.failures - 1));
    dialer.reconnectAttempts += 1;
    this._stats.reconnectScheduled += 1;
    this._stats.reconnectLastDelayMs = delay;
    const timer = setTimeout(() => {
      dialer.timer = null;
      if (!this.running || this._links.has(peerId)) return;
      this._dialPeer(peerId);
    }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
    dialer.timer = timer;
  }

  _dialPeer(peerId) {
    const dialer = this._dialers.get(peerId);
    if (!this.running || !dialer || dialer.connecting || this._links.has(peerId)) return;
    dialer.connecting = true;
    this._stats.connectAttempts += 1;
    const target = dialer.target;
    const attempt = { socket: null, timer: null, finished: false };
    dialer.current = attempt;

    const fail = (reason, { countConnect = true } = {}) => {
      if (attempt.finished) return;
      attempt.finished = true;
      if (attempt.timer) clearTimeout(attempt.timer);
      attempt.timer = null;
      if (dialer.current === attempt) {
        dialer.current = null;
        dialer.connecting = false;
        dialer.socket = null;
      }
      if (countConnect) this._stats.connectFailures += 1;
      this._stats.lastError = reason;
      if (attempt.socket) { try { attempt.socket.destroy(); } catch { /* ignore */ } }
      if (this.running) this._scheduleDial(peerId, reason);
    };

    let socket;
    try {
      socket = tls.connect({
        host: target.host,
        port: target.port,
        servername: target.servername,
        ca: this._ca,
        cert: this._cert,
        key: this._key,
        rejectUnauthorized: true,
        minVersion: TLS_MESH_MIN_VERSION,
        maxVersion: TLS_MESH_MIN_VERSION,
      });
    } catch (err) {
      fail(errorMessage(err));
      return;
    }
    attempt.socket = socket;
    dialer.socket = socket;
    this._sockets.add(socket);
    const timeoutMs = Math.max(this.connectTimeoutMs, this.handshakeTimeoutMs);
    attempt.timer = setTimeout(() => {
      this._stats.connectTimeouts += 1;
      fail('connect-timeout');
    }, timeoutMs);
    if (attempt.timer && typeof attempt.timer.unref === 'function') attempt.timer.unref();

    socket.on('error', (err) => {
      if (attempt.finished) return;
      this._stats.socketErrors += 1;
      this._stats.lastError = errorMessage(err);
      fail(this._stats.lastError);
    });
    socket.once('close', () => {
      this._sockets.delete(socket);
      if (!attempt.finished) fail('connect-closed');
    });
    socket.once('secureConnect', () => {
      if (attempt.finished) return;
      if (!this.running) { fail('stopped'); return; }
      const cert = socket.getPeerCertificate(true);
      const fingerprint = cert && cert.fingerprint256 ? normalizeFingerprint(cert.fingerprint256) : '';
      const expected = this._peerFingerprints.get(peerId);
      if (socket.authorized !== true || socket.getProtocol() !== TLS_MESH_MIN_VERSION || !expected || fingerprint !== expected) {
        this._stats.authFailures += 1;
        fail('tls-auth-failed', { countConnect: false });
        return;
      }
      if (this._links.has(peerId)) {
        this._stats.duplicateLinks += 1;
        fail('duplicate-link', { countConnect: false });
        return;
      }
      attempt.finished = true;
      if (attempt.timer) clearTimeout(attempt.timer);
      attempt.timer = null;
      dialer.current = null;
      dialer.connecting = false;
      dialer.socket = null;
      const wasReconnect = dialer.everConnected || dialer.failures > 0 || dialer.reconnectAttempts > 0;
      dialer.failures = 0;
      dialer.reconnectAttempts = 0;
      dialer.everConnected = true;
      if (wasReconnect) this._stats.reconnects += 1;
      this._attachSocket(socket, peerId, 'outbound');
    });
  }

  _attachSocket(socket, peerId, direction) {
    const link = {
      peerId,
      socket,
      direction,
      protocol: socket.getProtocol(),
      createdAt: Date.now(),
      buffer: Buffer.alloc(0),
      closed: false,
      protocolBroken: false,
    };
    this._links.set(peerId, link);
    this._stats.linksOpened += 1;
    if (direction === 'inbound') this._stats.inboundConnections += 1;
    else this._stats.outboundConnections += 1;
    socket.on('data', (chunk) => this._onData(link, chunk));
    socket.once('close', () => this._onLinkClose(link, 'socket-closed'));
    socket.on('error', (err) => {
      this._stats.socketErrors += 1;
      this._stats.lastError = errorMessage(err);
    });
    if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
    this._emit('link', { peerId, open: true, via: 'tls', direction, protocol: link.protocol });
  }

  _onData(link, chunk) {
    if (link.closed || link.protocolBroken) return;
    this._stats.bytesReceived += chunk.length;
    let buffer = link.buffer.length ? Buffer.concat([link.buffer, chunk]) : chunk;
    while (buffer.length >= TLS_MESH_FRAME_HEADER_BYTES) {
      const length = buffer.readUInt32BE(0);
      if (length < 1 || length > this.maxFrameBytes) {
        this._stats.oversizedFrames += 1;
        this._protocolClose(link, 'invalid-frame-length');
        return;
      }
      if (buffer.length < TLS_MESH_FRAME_HEADER_BYTES + length) break;
      const payload = buffer.subarray(TLS_MESH_FRAME_HEADER_BYTES, TLS_MESH_FRAME_HEADER_BYTES + length);
      let data;
      try {
        data = JSON.parse(payload.toString('utf8'));
      } catch {
        this._stats.parseErrors += 1;
        this._protocolClose(link, 'invalid-json');
        return;
      }
      if (!isPlainObject(data)) {
        this._stats.parseErrors += 1;
        this._protocolClose(link, 'non-object-frame');
        return;
      }
      buffer = buffer.subarray(TLS_MESH_FRAME_HEADER_BYTES + length);
      this._stats.messagesReceived += 1;
      this._stats.framesReceived += 1;
      this._emit('message', { from: link.peerId, data, via: 'tls' });
      if (link.closed || link.protocolBroken) return;
    }
    link.buffer = buffer.length ? Buffer.from(buffer) : Buffer.alloc(0);
  }

  _protocolClose(link, reason) {
    if (link.closed || link.protocolBroken) return;
    link.protocolBroken = true;
    this._stats.protocolErrors += 1;
    this._stats.lastError = reason;
    try { link.socket.destroy(); } catch { /* ignore */ }
  }

  _onLinkClose(link, reason) {
    if (link.closed) return;
    link.closed = true;
    link.buffer = Buffer.alloc(0);
    if (this._links.get(link.peerId) === link) {
      this._links.delete(link.peerId);
      this._stats.disconnects += 1;
      this._emit('link', { peerId: link.peerId, open: false, via: 'tls', reason });
    }
    if (this.running && (link.direction === 'outbound' || this._dialers.has(link.peerId))) {
      this._scheduleDial(link.peerId, reason || 'link-closed');
    }
  }

  _closeLink(link, reason) {
    try { link.socket.destroy(); } catch { /* ignore */ }
    this._onLinkClose(link, reason);
  }

  sendTo(peerId, data) {
    if (typeof peerId !== 'string' || peerId === this.peerId) return false;
    if (!this._peerFingerprints.has(peerId)) {
      this._stats.unknownTargets += 1;
      return false;
    }
    const link = this._links.get(peerId);
    if (!link || link.closed) return false;
    let payload;
    try {
      payload = Buffer.from(JSON.stringify(data), 'utf8');
    } catch {
      this._stats.sendErrors += 1;
      return false;
    }
    if (payload.length < 1 || payload.length > this.maxFrameBytes) {
      this._stats.oversizedFrames += 1;
      return false;
    }
    const socket = link.socket;
    if (socket.destroyed || !socket.writable) {
      this._stats.sendErrors += 1;
      return false;
    }
    const frameBytes = TLS_MESH_FRAME_HEADER_BYTES + payload.length;
    if (socket.writableLength + frameBytes > this.maxBufferedBytes) {
      this._stats.backpressureRejects += 1;
      return false;
    }
    const frame = Buffer.allocUnsafe(frameBytes);
    frame.writeUInt32BE(payload.length, 0);
    payload.copy(frame, TLS_MESH_FRAME_HEADER_BYTES);
    try {
      socket.write(frame);
    } catch {
      this._stats.sendErrors += 1;
      return false;
    }
    this._stats.messagesSent += 1;
    this._stats.framesSent += 1;
    this._stats.bytesSent += payload.length;
    return true;
  }

  sendBroadcast(data) {
    let any = false;
    for (const peerId of [...this._links.keys()]) {
      if (this.sendTo(peerId, data)) any = true;
    }
    return any;
  }

  stats() {
    let inbound = 0;
    let outbound = 0;
    let tls13Links = 0;
    let reconnectTimers = 0;
    for (const link of this._links.values()) {
      if (link.closed) continue;
      if (link.direction === 'inbound') inbound += 1;
      else outbound += 1;
      if (link.protocol === TLS_MESH_MIN_VERSION) tls13Links += 1;
    }
    for (const dialer of this._dialers.values()) if (dialer.timer) reconnectTimers += 1;
    return {
      ...this._stats,
      peerId: this.peerId,
      running: this.running,
      listening: !!(this._server && this._server.listening),
      port: this._listening ? this._listening.port : null,
      configuredPeers: this._peers.size,
      openLinks: this._links.size,
      inboundLinks: inbound,
      outboundLinks: outbound,
      tls13Links,
      reconnect: this.reconnect,
      reconnectMinMs: this.reconnectMinMs,
      reconnectMaxMs: this.reconnectMaxMs,
      reconnectJitter: this.reconnectJitter,
      reconnectTimers,
      maxFrameBytes: this.maxFrameBytes,
      maxBufferedBytes: this.maxBufferedBytes,
    };
  }
}