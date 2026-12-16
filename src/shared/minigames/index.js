import * as mashRace from './mash-race.js';
import * as meteorDodge from './meteor-dodge.js';
import * as coinGrab from './coin-grab.js';
import * as sumoPush from './sumo-push.js';
import * as bombPass from './bomb-pass.js';
import * as rpsArena from './rps-arena.js';
import * as speedTetris from './speed-tetris.js';
import * as whackMole from './whack-mole.js';
import * as tugWar from './tug-war.js';

const MODULES = [mashRace, meteorDodge, coinGrab, sumoPush, bombPass, rpsArena, speedTetris, whackMole, tugWar];

export const MINIGAMES = {};
for (const m of MODULES) MINIGAMES[m.meta.id] = { ...m.meta, createSim: m.createSim };
export const MINIGAME_IDS = MODULES.map((m) => m.meta.id);
export const MINIGAME_META = MODULES.map((m) => m.meta);

export function createMinigame(id, { players, seed }) {
  const game = MINIGAMES[id];
  if (!game) throw new Error('unknown minigame: ' + id);
  return game.createSim({ players, seed });
}