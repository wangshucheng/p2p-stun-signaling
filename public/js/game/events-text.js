import { ITEMS } from '/shared/items.js';
import { EVENT_CARDS, TILE_META } from '/shared/constants.js';
import { MINIGAMES } from '/shared/minigames/index.js';

export function playerName(state, id) {
  const p = state && state.players && state.players.find((x) => x.id === id);
  return p ? p.name : '玩家';
}

function itemLabel(id) {
  const it = ITEMS[id];
  return it ? `${it.icon}${it.name}` : String(id);
}

/** Turns a GameCore event into a short human-readable toast line (or null to skip). */
export function formatEvent(state, ev) {
  if (!ev || !ev.type) return null;
  const n = (id) => playerName(state, id);
  switch (ev.type) {
    case 'roll':
      if (ev.source === 'teleport') return `${n(ev.playerId)} 传送前进了 ${ev.steps} 步`;
      return `${n(ev.playerId)} 掷出了 ${ev.dice}${ev.bonus ? ` +${ev.bonus}` : ''} 点${ev.cursed ? '（被诅咒只能出 1）' : ''}`;
    case 'coins': {
      if (!ev.delta) return null;
      const sign = ev.delta > 0 ? '+' : '';
      return `${n(ev.playerId)} ${sign}${ev.delta} 🪙`;
    }
    case 'itemGain':
      return `${n(ev.playerId)} 获得道具 ${itemLabel(ev.itemId)}`;
    case 'itemBought':
      return `${n(ev.playerId)} 购买了 ${itemLabel(ev.itemId)}`;
    case 'itemUsed':
      return `${n(ev.playerId)} 使用了 ${itemLabel(ev.itemId)}${ev.targetId ? ` → ${n(ev.targetId)}` : ''}`;
    case 'itemStolen':
      return `${n(ev.playerId)} 抢走了 ${n(ev.targetId)} 的 ${itemLabel(ev.itemId)}`;
    case 'inventoryFull':
      return `${n(ev.playerId)} 道具已满（最多 3 件）`;
    case 'trapPlaced':
      return `${n(ev.playerId)} 在 ${ev.tile} 号格放了香蕉皮 🍌`;
    case 'trap':
      return `${n(ev.playerId)} 踩到香蕉皮，下回合暂停！`;
    case 'shieldBlocked':
      return `${n(ev.playerId)} 的护盾抵挡了负面效果`;
    case 'swap':
      return `🔄 ${n(ev.a)} 与 ${n(ev.b)} 交换了位置`;
    case 'cursed':
      return `${n(ev.playerId)} 被诅咒：下次只能掷出 1`;
    case 'frozen':
      return `🧊 ${n(ev.playerId)} 被急冻：下回合暂停`;
    case 'skip':
      return `${n(ev.playerId)} 倒霉一天：下回合暂停`;
    case 'turnSkipped':
      return `${n(ev.playerId)} 被跳过回合`;
    case 'extraRoll':
      return `${n(ev.playerId)} 获得额外掷骰机会！`;
    case 'minigameTile':
      return `${n(ev.playerId)} 踩中小游戏格 🎮`;
    case 'minigameEnd': {
      const title = (MINIGAMES[ev.id] && MINIGAMES[ev.id].name) || ev.id;
      const champ = ev.ranking && ev.ranking[0];
      return `🎮 ${title} 结束：${champ ? n(champ) + ' 夺冠 +1🏆' : ''}`;
    }
    case 'eventCard': {
      const c = EVENT_CARDS[ev.card];
      return c ? `${c.icon} ${n(ev.playerId)} 抽到「${c.name}」：${c.desc}` : null;
    }
    case 'gameStart':
      return '游戏开始！';
    default:
      return null;
  }
}

export function tileInfo(t) {
  return TILE_META[t] || TILE_META.start;
}