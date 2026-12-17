#!/usr/bin/env node
/**
 * Standalone ledger HTTP service (single instance + JSONL WAL).
 * Env:
 *   P2P_LEDGER_PORT (default 8790)
 *   P2P_LEDGER_HOST (default 127.0.0.1)
 *   P2P_LEDGER_WAL  (default data/ledger.wal.jsonl)
 *   P2P_LEDGER_ADMIN_TOKEN (optional; when set, admin routes require X-Ledger-Admin-Token)
 *   P2P_LEDGER_SEED (optional 32-byte hex Ed25519 seed for ledger identity)
 */
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { LedgerService } from '../src/chain/ledger.js';
import { createLedgerHttpServer } from '../src/chain/ledger-http.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.P2P_LEDGER_PORT || 8790);
const host = process.env.P2P_LEDGER_HOST || '127.0.0.1';
const walPath = process.env.P2P_LEDGER_WAL || path.join(ROOT, 'data', 'ledger.wal.jsonl');
const adminToken = process.env.P2P_LEDGER_ADMIN_TOKEN || crypto.randomBytes(16).toString('hex');
const ledgerSeed = process.env.P2P_LEDGER_SEED || null;

const ledger = new LedgerService({ walPath, ledgerSeed });
const server = createLedgerHttpServer({ ledger, adminToken });
server.listen(port, host, () => {
  console.log(JSON.stringify({
    ok: true, service: 'pummel-chain-ledger', host, port,
    walPath, adminTokenSet: !!process.env.P2P_LEDGER_ADMIN_TOKEN,
    ledgerPubkey: ledger.ledgerKey.publicKeyHex,
    events: ledger.events.length,
  }));
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);