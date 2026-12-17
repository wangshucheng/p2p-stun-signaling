/**
 * Sharded state root and Merkle / hand-hash commitment primitives.
 *
 * state_root = Blake3(0x01 || r_units || r_entities || r_hand || r_map || r_turn || r_rng)
 * Each r_* is a Merkle root over domain-separated leaf hashes of one subsystem, which lets
 * divergence checks pinpoint which subsystem disagrees (deterministic bug vs cheat).
 *
 * Hand commitments: card_leaf = Blake3(0x02 || u16(cardId len) || cardId || nonce16);
 * deck_root = Merkle(card_leaf...) ; hand slots hold only 32-byte card_leaf hashes and are
 * opened with (cardId, nonce, merkle_path) when a card is played/drawn.
 */
import { blake3 } from './blake3.js';
import { concatBytes, utf8, bytesEqual, zeroBytes, ByteWriter, ByteReader } from './bytes.js';

export const STATE_ROOT_DOMAIN = 0x01;
export const MERKLE_LEAF_PREFIX = 0x00;
export const MERKLE_NODE_PREFIX = 0x01;
export const CARD_LEAF_PREFIX = 0x02;

export const SHARD_NAMES = ['units', 'entities', 'hand', 'map', 'turn', 'rng'];

export function hashLeaf(data) {
  return blake3(concatBytes(new Uint8Array([MERKLE_LEAF_PREFIX]), data));
}

export function hashNode(left, right) {
  return blake3(concatBytes(new Uint8Array([MERKLE_NODE_PREFIX]), left, right));
}

/** Generic Merkle root over 32-byte leaf nodes; odd levels promote the last node unchanged. */
export function merkleRootFromNodes(nodes) {
  if (!nodes || !nodes.length) return zeroBytes(32);
  for (const n of nodes) {
    if (!n || n.length !== 32) throw new RangeError('Merkle leaf nodes must be 32 bytes');
  }
  let level = nodes.map((n) => n.slice());
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length) next.push(hashNode(level[i], level[i + 1]));
      else next.push(level[i]);
    }
    level = next;
  }
  return level[0];
}

/** Merkle root over arbitrary leaf payloads (leaf = Blake3(0x00 || payload)). */
export function merkleRootOfPayloads(payloads) {
  return merkleRootFromNodes(payloads.map((p) => hashLeaf(p)));
}

/** Merkle inclusion proof for a node index. */
export function merkleProofFromNodes(nodes, index) {
  if (!Array.isArray(nodes) || index < 0 || index >= nodes.length) throw new RangeError('Merkle index out of range');
  let level = nodes.map((n) => n.slice());
  let idx = index;
  const siblings = [];
  while (level.length > 1) {
    if (idx % 2 === 0) {
      if (idx + 1 < level.length) siblings.push(level[idx + 1]);
    } else {
      siblings.push(level[idx - 1]);
    }
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length) next.push(hashNode(level[i], level[i + 1]));
      else next.push(level[i]);
    }
    level = next;
    idx = Math.floor(idx / 2);
  }
  return { index, leafCount: nodes.length, siblings };
}

export function verifyMerkleProofFromNodes(root, leafNode, proof) {
  try {
    if (!root || root.length !== 32 || !leafNode || leafNode.length !== 32) return false;
    let idx = proof.index;
    let count = proof.leafCount;
    if (!Number.isInteger(idx) || !Number.isInteger(count) || idx < 0 || idx >= count || count <= 0) return false;
    let cur = leafNode.slice();
    let s = 0;
    while (count > 1) {
      if (idx % 2 === 0) {
        if (idx + 1 < count) {
          if (s >= proof.siblings.length) return false;
          cur = hashNode(cur, proof.siblings[s++]);
        }
      } else {
        if (s >= proof.siblings.length) return false;
        cur = hashNode(proof.siblings[s++], cur);
      }
      count = Math.ceil(count / 2);
      idx = Math.floor(idx / 2);
    }
    if (s !== proof.siblings.length) return false;
    return bytesEqual(cur, root);
  } catch {
    return false;
  }
}

/** Card leaf hash: Blake3(0x02 || u16(len) || cardId || nonce16). */
export function cardLeafHash(cardId, nonce16) {
  if (!nonce16 || nonce16.length !== 16) throw new RangeError('card nonce must be 16 bytes');
  const idBytes = utf8(cardId);
  if (idBytes.length > 0xffff) throw new RangeError('card id too long');
  const w = new ByteWriter();
  w.u8(CARD_LEAF_PREFIX).u16(idBytes.length).bytes(idBytes).bytes(nonce16);
  return blake3(w.finish());
}

export function buildDeckTree(openings) {
  // openings: [{cardId, nonce}] -> leaves + root
  const leaves = openings.map((o) => cardLeafHash(o.cardId, o.nonce));
  return { leaves, root: merkleRootFromNodes(leaves) };
}

export function openCardFromDeck(leaves, index) {
  if (index < 0 || index >= leaves.length) throw new RangeError('card index out of range');
  return {
    index,
    leaf: leaves[index],
    proof: merkleProofFromNodes(leaves, index),
  };
}

export function verifyCardOpening(deckRoot, slotLeaf, opening) {
  if (!opening || !slotLeaf || slotLeaf.length !== 32) return false;
  let leaf;
  try { leaf = cardLeafHash(opening.cardId, opening.nonce); } catch { return false; }
  if (!bytesEqual(leaf, slotLeaf)) return false;
  return verifyMerkleProofFromNodes(deckRoot, leaf, opening.proof);
}

function shardLeaf(value) {
  if (value instanceof Uint8Array) return hashLeaf(value);
  if (typeof value === 'string') return hashLeaf(utf8(value));
  return hashLeaf(utf8(JSON.stringify(value)));
}

/**
 * Compute the 6 shard roots and the final state root from arrays of shard leaf values.
 * `shards`: { units:[], entities:[], hand:[Uint8Array32], map:[], turn:[], rng:[] }
 * For `hand`, entries are already 32-byte hand slot hashes and become Merkle leaf nodes directly.
 */
export function computeShardRoots(shards) {
  const roots = {};
  for (const name of SHARD_NAMES) {
    const list = shards[name] || [];
    if (name === 'hand') roots[name] = merkleRootFromNodes(list);
    else roots[name] = merkleRootFromNodes(list.map(shardLeaf));
  }
  return roots;
}

export function stateRootFromShards(roots) {
  const parts = [new Uint8Array([STATE_ROOT_DOMAIN])];
  for (const name of SHARD_NAMES) {
    if (!roots[name] || roots[name].length !== 32) throw new RangeError(`missing shard root: ${name}`);
    parts.push(roots[name]);
  }
  return blake3(concatBytes(...parts));
}

export function computeStateRoot(shards) {
  return stateRootFromShards(computeShardRoots(shards));
}

/** Compare two shard-root sets and return which shard names differ (empty = identical). */
export function diffShards(a, b) {
  const out = [];
  for (const name of SHARD_NAMES) {
    if (!a[name] || !b[name] || !bytesEqual(a[name], b[name])) out.push(name);
  }
  return out;
}

export function encodeMerkleProof(proof) {
  const w = new ByteWriter();
  w.u32(proof.index).u32(proof.leafCount).u16(proof.siblings.length);
  for (const s of proof.siblings) w.fixed(s, 32, 'sibling');
  return w.finish();
}

export function decodeMerkleProof(bytes) {
  const r = new ByteReader(bytes);
  const index = r.u32();
  const leafCount = r.u32();
  const n = r.u16();
  const siblings = [];
  for (let i = 0; i < n; i += 1) siblings.push(r.fixed(32, 'sibling'));
  r.expectEnd('merkle proof');
  return { index, leafCount, siblings };
}