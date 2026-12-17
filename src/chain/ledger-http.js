/**
 * Minimal zero-dependency HTTP front for LedgerService (single-instance + WAL deployment).
 * JSON only. Admin endpoints require X-Ledger-Admin-Token.
 */
import http from 'node:http';
import { bytesToHex, hexToBytes } from './bytes.js';
import { LedgerError } from './ledger.js';

const MAX_BODY = 1024 * 1024;

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new LedgerError('BODY_TOO_LARGE', 'request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) { resolve({}); return; }
      try {
        const obj = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) reject(new LedgerError('BAD_REQUEST', 'JSON object expected'));
        else resolve(obj);
      } catch {
        reject(new LedgerError('BAD_REQUEST', 'invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function feeRecordFromBody(body) {
  const rec = body.feeRecord || body;
  const bytes = rec.bytes ? (typeof rec.bytes === 'string' ? hexToBytes(rec.bytes) : new Uint8Array(rec.bytes)) : null;
  return {
    pubkey: rec.pubkey || null,
    kind: Number(rec.kind),
    amount: rec.amount,
    nonce: Number(rec.nonce),
    sig: rec.sig ? (typeof rec.sig === 'string' ? hexToBytes(rec.sig) : new Uint8Array(rec.sig)) : null,
    bytes,
  };
}

export function createLedgerHttpServer({ ledger, adminToken = '', linearizableReads = false } = {}) {
  if (!ledger) throw new Error('ledger required');
  if (typeof linearizableReads !== 'boolean') throw new TypeError('linearizableReads must be boolean');
  const useLinearizableReads = linearizableReads && typeof ledger.linearizableRead === 'function';
  const readLedger = (method, args) => {
    if (useLinearizableReads) return ledger.linearizableRead(method, args);
    return ledger[method](...args);
  };
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const method = req.method || 'GET';
      if (method === 'GET' && path === '/health') {
        sendJson(res, 200, { ok: true, service: 'pummel-chain-ledger', ...ledger.stats() });
        return;
      }
      const adminCheck = () => {
        if (!adminToken) return true;
        return (req.headers['x-ledger-admin-token'] || '') === adminToken;
      };
      if (method === 'POST' && path === '/accounts') {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = await readJson(req);
        const account = await ledger.createAccount(body.pubkey, {
          balance: body.balance || 0,
          staked: body.staked || 0,
          reputation: body.reputation || 0,
        });
        sendJson(res, 201, { ok: true, account: { ...account, balance: account.balance.toString(), staked: account.staked.toString() } });
        return;
      }
      const mAccount = path.match(/^\/accounts\/([0-9a-fA-F]{64})$/);
      if (method === 'GET' && mAccount) {
        const account = await readLedger('getAccount', [mAccount[1]]);
        if (!account) { sendJson(res, 404, { ok: false, error: { code: 'NO_ACCOUNT', message: 'not found' } }); return; }
        sendJson(res, 200, { ok: true, account: { ...account, balance: account.balance.toString(), staked: account.staked.toString() } });
        return;
      }
      if (method === 'POST' && path === '/sessions') {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = await readJson(req);
        const out = await ledger.requestSession({
          hostPubkey: body.hostPubkey, rulesHash: body.rulesHash,
          rewardBudget: body.rewardBudget || 0, feeCreate: body.feeCreate ?? 10, feeJoin: body.feeJoin ?? 5,
          escrowRef: body.escrowRef || '',
        });
        sendJson(res, 201, out);
        return;
      }
      const mSession = path.match(/^\/sessions\/([0-9a-fA-F]{32})$/);
      if (method === 'GET' && mSession) {
        const s = await readLedger('getSession', [mSession[1]]);
        if (!s) { sendJson(res, 404, { ok: false, error: { code: 'NO_SESSION', message: 'not found' } }); return; }
        sendJson(res, 200, { ok: true, session: s });
        return;
      }
      const mActivate = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/activate$/);
      if (method === 'POST' && mActivate) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = await readJson(req);
        const players = (body.players || []).map((p) => ({
          playerId: Number(p.playerId), pubkey: p.pubkey, feeRecord: feeRecordFromBody(p),
        }));
        const out = await ledger.activateSession(mActivate[1], {
          players, miners: body.miners, params: body.params || null,
          genesisHash: body.genesisHash || null, initialStateRoot: body.initialStateRoot || null,
        });
        sendJson(res, 200, out);
        return;
      }
      const mViolation = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/violations$/);
      if (method === 'POST' && mViolation) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = await readJson(req);
        const out = await ledger.markPlayerViolation(mViolation[1], {
          playerId: body.playerId, kind: body.kind, epoch: body.epoch ?? null, evidence: body.evidence ?? null,
        });
        sendJson(res, 200, out);
        return;
      }
      const mBind = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/bind-genesis$/);
      if (method === 'POST' && mBind) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = await readJson(req);
        const out = await ledger.bindGenesis(mBind[1], { genesisHash: body.genesisHash, initialStateRoot: body.initialStateRoot });
        sendJson(res, 200, out);
        return;
      }
      const mCancel = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/cancel$/);
      if (method === 'POST' && mCancel) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = await readJson(req);
        const out = await ledger.cancelSession(mCancel[1], { reason: body.reason, nowMs: body.nowMs });
        sendJson(res, 200, out);
        return;
      }
      if (method === 'POST' && path === '/maintenance/expire-sessions') {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = await readJson(req);
        const out = await ledger.expireSessions({
          nowMs: body.nowMs, pendingTtlMs: body.pendingTtlMs, activeTtlMs: body.activeTtlMs,
        });
        sendJson(res, 200, out);
        return;
      }
      const mArb = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/arbitration$/);
      if (method === 'GET' && mArb) {
        const session = await readLedger('getSession', [mArb[1]]);
        if (!session) { sendJson(res, 404, { ok: false, error: { code: 'NO_SESSION', message: 'not found' } }); return; }
        const arbitration = await readLedger('getArbitration', [mArb[1]]);
        if (!arbitration) { sendJson(res, 404, { ok: false, error: { code: 'NO_ARBITRATION', message: 'not found' } }); return; }
        sendJson(res, 200, { ok: true, arbitration });
        return;
      }
      const mArbOpen = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/arbitration\/open$/);
      if (method === 'POST' && mArbOpen) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = await readJson(req);
        const out = await ledger.openArbitration(mArbOpen[1], { reason: body.reason, nowMs: body.nowMs });
        sendJson(res, 200, out);
        return;
      }
      const mArbPropose = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/arbitration\/propose$/);
      if (method === 'POST' && mArbPropose) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = await readJson(req);
        const out = await ledger.proposeArbitration(mArbPropose[1], {
          allocations: body.allocations, resolution: body.resolution,
          timelockMs: body.timelockMs, nowMs: body.nowMs,
        });
        sendJson(res, 200, out);
        return;
      }
      const mArbFinalize = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/arbitration\/finalize$/);
      if (method === 'POST' && mArbFinalize) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = await readJson(req);
        const out = await ledger.finalizeArbitration(mArbFinalize[1], { nowMs: body.nowMs });
        sendJson(res, 200, out);
        return;
      }
      const mArbCancel = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/arbitration\/cancel$/);
      if (method === 'POST' && mArbCancel) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = await readJson(req);
        const out = await ledger.cancelArbitration(mArbCancel[1], { reason: body.reason, nowMs: body.nowMs });
        sendJson(res, 200, out);
        return;
      }
      const mSettle = path.match(/^\/sessions\/([0-9a-fA-F]{32})\/settle$/);
      if (method === 'POST' && mSettle) {
        if (!adminCheck()) { sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'admin token required' } }); return; }
        const body = await readJson(req);
        const endBlock = typeof body.endBlock === 'string' ? hexToBytes(body.endBlock) : body.endBlock;
        const out = await ledger.settleSession(mSettle[1], { endBlock, rewards: body.rewards || [], headers: body.headers || [] });
        sendJson(res, 200, out);
        return;
      }
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'unknown route' } });
    } catch (err) {
      const code = err && err.code ? err.code : 'INTERNAL_ERROR';
      const status = ['BAD_REQUEST', 'BAD_AMOUNT', 'BAD_FIELD', 'BAD_FEE_RECORD', 'BAD_FEE_SIG', 'BAD_PLAYERS', 'BAD_MINERS', 'BAD_PUBKEY', 'BAD_VIOLATION', 'BAD_ALLOCATION', 'BAD_END_BLOCK_SIGS', 'BAD_RESULT', 'FEES_MISMATCH', 'REWARDS_ROOT_MISMATCH', 'INSUFFICIENT_ESCROW', 'CHAIN_DISCONTINUITY', 'BAD_HEADER', 'BAD_HEADER_SIG', 'GENESIS_NOT_BOUND', 'BAD_HOST', 'SESSION_MISMATCH'].includes(code) ? 400
        : (code === 'NO_SESSION' || code === 'NO_ACCOUNT' || code === 'NO_ARBITRATION' ? 404
          : (code === 'ALREADY_SETTLED' || code === 'BAD_STATUS' || code === 'ACCOUNT_EXISTS'
            || code === 'NOT_AUDIT_FROZEN' || code === 'ARBITRATION_PROPOSED'
            || code === 'TIMELOCK_ACTIVE' || code === 'ALREADY_FINALIZED' ? 409
            : (code === 'INSUFFICIENT_BALANCE' || code === 'INSUFFICIENT_STAKE' ? 402
              : (code === 'NOT_LEADER' ? 421
                : (code === 'NOT_READY' || code === 'CLOSED' ? 503
                  : (code === 'READ_TIMEOUT' ? 504 : 500))))));
      if (status === 500 && !err.code) console.error('[ledger-http]', err);
      if (err && code === 'NOT_LEADER' && err.leaderId) res.setHeader('X-Raft-Leader', String(err.leaderId));
      const errorBody = { code, message: String(err && err.message ? err.message : err) };
      if (err && code === 'NOT_LEADER' && err.leaderId) errorBody.leaderId = err.leaderId;
      sendJson(res, status, { ok: false, error: errorBody });
    }
  });
}

export function normalizePubkeyHex(pubkey) {
  return pubkey instanceof Uint8Array ? bytesToHex(pubkey) : String(pubkey).toLowerCase();
}