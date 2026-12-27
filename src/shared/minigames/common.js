export const WORLD = { w: 800, h: 450 };

export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const dist = (ax, ay, bx, by) => {
  const dx = ax - bx;
  const dy = ay - by;
  return Math.sqrt(dx * dx + dy * dy);
};

export function blankInput() {
  return { left: false, right: false, up: false, down: false, action: false };
}

export function normalizeInput(input) {
  const src = input || {};
  return {
    left: !!src.left, right: !!src.right, up: !!src.up, down: !!src.down, action: !!src.action,
  };
}

export function edge(input, prev, key) {
  return !!input[key] && !(prev && prev[key]);
}

export function dirFromInput(input) {
  let dx = (input.right ? 1 : 0) - (input.left ? 1 : 0);
  let dy = (input.down ? 1 : 0) - (input.up ? 1 : 0);
  if (dx && dy) { dx *= Math.SQRT1_2; dy *= Math.SQRT1_2; }
  return { dx, dy };
}

/** Return ids ordered best -> worst for "survival" games. `eliminated` is in elimination order. */
export function survivalRanking(allIds, eliminated, aliveIds) {
  const aliveSet = new Set(aliveIds);
  const alive = allIds.filter((id) => aliveSet.has(id));
  return alive.concat(eliminated.slice().reverse().filter((id) => !aliveSet.has(id)));
}