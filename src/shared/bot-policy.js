/**
 * Deterministic board bot policy shared by the chain executor and tests.
 * Browser-safe pure module: no `node:*` imports, no chain imports, randomness only
 * through the injected `rng` ({ next(): number, int(min: number, max: number): number }).
 */
import { ITEMS, ITEM_ORDER } from './items.js';

export const BOT_OP = Object.freeze({ ROLL: 1, USE_ITEM: 2, SHOP_BUY: 3 });

const SHOP_CLOSE_ARG = 255;

/**
 * @typedef {object} BoardBotOp
 * @property {number} op
 * @property {number} argA
 * @property {number} argB
 */

/**
 * Heuristic board bot (mirrors the online-session heuristic):
 *  - shop: 75% chance to buy one affordable item if the hand has room, then always close shop
 *  - roll: 55% chance to use a random held item (random other seat for target:'other'), then roll
 * @param {{ phase?: string, players?: Array<{ items?: string[], coins?: number }>, currentSeat?: number, turn?: { phase?: string, itemUsed?: boolean } | null }} coreState plain GameCore.state object (read-only)
 * @param {{ next(): number, int(min: number, max: number): number }} rng
 * @returns {BoardBotOp[]}
 */
export function chooseBoardBotOps(coreState, rng) {
  if (!coreState || coreState.phase !== 'playing') return [];
  const players = Array.isArray(coreState.players) ? coreState.players : [];
  const cur = players[coreState.currentSeat];
  if (!cur) return [];
  /** @type {BoardBotOp[]} */
  const ops = [];
  const turnPhase = coreState.turn && coreState.turn.phase === 'shop'
    ? 'shop'
    : (coreState.turn && coreState.turn.phase === 'roll' ? 'roll' : 'other');
  if (turnPhase === 'shop') {
    if (rng.next() < 0.75 && cur.items.length < 3) {
      /** @type {number[]} */
      const affordable = [];
      for (let i = 0; i < ITEM_ORDER.length; i += 1) {
        const def = ITEMS[ITEM_ORDER[i]];
        if (def && def.cost <= cur.coins) affordable.push(i);
      }
      if (affordable.length) {
        ops.push({ op: BOT_OP.SHOP_BUY, argA: affordable[rng.int(0, affordable.length - 1)], argB: 0 });
      }
    }
    ops.push({ op: BOT_OP.SHOP_BUY, argA: SHOP_CLOSE_ARG, argB: 0 });
    return ops;
  }
  if (turnPhase === 'roll') {
    if (!coreState.turn.itemUsed && cur.items.length > 0 && rng.next() < 0.55) {
      const itemId = cur.items[rng.int(0, cur.items.length - 1)];
      const def = ITEMS[itemId];
      const argA = ITEM_ORDER.indexOf(itemId);
      if (def && argA >= 0) {
        if (def.target === 'other') {
          /** @type {number[]} */
          const others = [];
          for (let s = 0; s < players.length; s += 1) if (s !== coreState.currentSeat) others.push(s);
          if (others.length) {
            ops.push({ op: BOT_OP.USE_ITEM, argA, argB: others[rng.int(0, others.length - 1)] });
          }
        } else {
          ops.push({ op: BOT_OP.USE_ITEM, argA, argB: 0 });
        }
      }
    }
    ops.push({ op: BOT_OP.ROLL, argA: 0, argB: 0 });
  }
  return ops;
}