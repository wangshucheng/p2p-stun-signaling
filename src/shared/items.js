export const ITEMS = {
  rocketDice: { id: 'rocketDice', name: '火箭骰子', icon: '🚀', cost: 8, target: 'self', desc: '下次移动额外 +4 步' },
  banana: { id: 'banana', name: '香蕉皮', icon: '🍌', cost: 5, target: 'self', desc: '在脚下放陷阱，踩到的人下回合停一次' },
  stealCoins: { id: 'stealCoins', name: '顺手牵羊', icon: '💰', cost: 10, target: 'other', desc: '偷取目标 30% 金币（最多 15）' },
  stealItem: { id: 'stealItem', name: '道具大盗', icon: '🎒', cost: 12, target: 'other', desc: '随机抢走目标一件道具' },
  swap: { id: 'swap', name: '移形换位', icon: '🔄', cost: 14, target: 'other', desc: '与目标交换棋盘位置' },
  teleport: { id: 'teleport', name: '传送卷轴', icon: '🌀', cost: 6, target: 'self', desc: '立刻随机前进 1-6 步并结算落点' },
  shield: { id: 'shield', name: '铁皮护盾', icon: '🛡️', cost: 8, target: 'self', desc: '抵挡下一次金币损失或负面效果' },
  doubleRoll: { id: 'doubleRoll', name: '连击骰子', icon: '🎲', cost: 12, target: 'self', desc: '本回合移动后再掷一次' },
  mischief: { id: 'mischief', name: '恶作剧炸弹', icon: '💣', cost: 14, target: 'all-others', desc: '其他所有玩家各损失 3 金币' },
  curse: { id: 'curse', name: '倒霉诅咒', icon: '🧿', cost: 9, target: 'other', desc: '目标下一回合只能掷出 1 点' },
  freeze: { id: 'freeze', name: '急冻怀表', icon: '🧊', cost: 11, target: 'other', desc: '把目标冻住，下一回合暂停一次（护盾可挡）' },
  magnet: { id: 'magnet', name: '磁力手套', icon: '🧲', cost: 9, target: 'all-others', desc: '从其他每名玩家各吸取 2 金币（护盾可挡）' },
};

export const ITEM_ORDER = Object.keys(ITEMS);
export const ITEM_HAND_LIMIT = 3;

export function itemById(id) {
  return ITEMS[id] || null;
}