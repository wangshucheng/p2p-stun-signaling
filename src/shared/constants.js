export const PROTOCOL_VERSION = 2;
export const MAX_PLAYERS = 8;
export const LOCAL_HUMAN_MAX = 4;
export const ITEM_HAND_LIMIT = 3;
export const START_BONUS = 5;
export const COIN_START = 10;

export const PHASE = { LOBBY: 'lobby', PLAYING: 'playing', FINISHED: 'finished' };
export const TURN_PHASE = { IDLE: 'idle', ROLL: 'roll', RESOLVING: 'resolving', SHOP: 'shop', MINIGAME: 'minigame' };

export const BOARD_IDS = ['town', 'volcano', 'candy', 'space', 'pirate'];
export const MINIGAME_ROUND_MS = 1500;

export const TILE_META = {
  start: { name: '起点', icon: '🏁', color: '#4aa8ff' },
  coin: { name: '金币', icon: '🪙', color: '#ffd166' },
  bonus: { name: '宝箱金币', icon: '💎', color: '#3ddc97' },
  chest: { name: '道具箱', icon: '🎁', color: '#c792ea' },
  shop: { name: '道具商店', icon: '🛒', color: '#4aa8ff' },
  minigame: { name: '小游戏', icon: '🎮', color: '#ff7a9c' },
  event: { name: '命运事件', icon: '❓', color: '#ffb454' },
  warp: { name: '传送门', icon: '🌀', color: '#7aa2f7' },
};

export const EVENT_CARDS = {
  gift: { name: '天上掉馅饼', desc: '+8 金币', icon: '🎁' },
  tax: { name: '被收过路费', desc: '-5 金币', icon: '🧾' },
  jackpot: { name: '意外横财', desc: '+12 金币', icon: '💰' },
  item: { name: '神秘包裹', desc: '获得一个随机道具', icon: '📦' },
  swap: { name: '乾坤大挪移', desc: '与随机玩家交换位置', icon: '🔄' },
  toll: { name: '集体恶作剧', desc: '其他所有玩家 -2 金币', icon: '😈' },
  skip: { name: '倒霉一天', desc: '下回合暂停一次', icon: '💤' },
};