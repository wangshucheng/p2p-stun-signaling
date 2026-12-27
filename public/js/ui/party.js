import { h } from './dom.js';
import { chainStatusEl } from './chain.js';
import { mountScreen, staggerIn, pulseOnce, softIn, floatText, shake, rollDice, confetti } from './motion.js';
import { drawBoard, PLAYER_COLORS, BOARD_W, BOARD_H } from '../game/board-view.js';
import { drawMinigame, MG_W, MG_H } from '../game/minigame-view.js';
import { moveSteps } from '../game/fx-math.js';
import { ITEMS, ITEM_ORDER } from '/shared/items.js';
import { MINIGAMES } from '/shared/minigames/index.js';

const BOARD_NAMES = { town: '欢乐小镇', volcano: '火山岛', candy: '糖果乐园', space: '太空站', pirate: '海盗湾' };

/**
 * Plain-text HUD line for a chain-native party session (rendered via textContent).
 * @param {any} chainStatus
 * @param {'local'|'host'|'guest'|string} mode
 * @returns {string}
 */
export function formatChainNativeHud(chainStatus, mode) {
  const cs = chainStatus && typeof chainStatus === 'object' ? chainStatus : {};
  if (cs.phaseLabel === 'preparing') return '链对局准备中（等待签名与激活）…';
  const confirmed = Number.isInteger(cs.confirmedEpoch) && cs.confirmedEpoch >= 0 ? cs.confirmedEpoch : 0;
  let text;
  if (mode === 'local') {
    const total = Number.isInteger(cs.totalMiners) && cs.totalMiners > 0 ? cs.totalMiners : 4;
    text = `本地链 BFT · epoch ${confirmed} · ${total} 本地矿工（同机）`;
  } else {
    const independent = Number.isFinite(Number(cs.independentMiners)) ? Number(cs.independentMiners) : 0;
    const fallback = Number.isFinite(Number(cs.fallbackMiners)) ? Number(cs.fallbackMiners) : 0;
    const pool = cs.playerPool !== undefined && cs.playerPool !== null ? String(cs.playerPool) : '0';
    text = `链原生 · epoch ${confirmed} · 独立矿工 ${independent}/4${fallback > 0 ? '（补位 ' + fallback + '）' : ''} · 奖池 ${pool} 积分`;
  }
  if (cs.bankSettled) text += ' · 积分奖池已结算';
  return text;
}

/**
 * Fault-domain honesty tooltip for the chain HUD (spec §12.2).
 * @param {any} chainStatus
 * @param {string} [mode]
 * @returns {string}
 */
export function formatChainFaultDomainTooltip(chainStatus, mode = 'guest') {
  const cs = chainStatus && typeof chainStatus === 'object' ? chainStatus : {};
  if (mode === 'local') {
    return '本地同屏 · 4 矿工同机 BFT（4 个矿工共享本机故障域，不冒充独立分布式节点）';
  }
  const independent = Number.isFinite(Number(cs.independentMiners)) ? Number(cs.independentMiners) : 0;
  const fallback = Number.isFinite(Number(cs.fallbackMiners)) ? Number(cs.fallbackMiners) : 0;
  if (fallback > 0) {
    return `在线独立矿工 ${independent} 个，房主本机补位 ${fallback} 个（补位矿工与原矿工同机故障域，不冒充独立节点）`;
  }
  return `在线独立矿工 ${independent} 个（无房主本机补位，矿工分布在 ${independent} 个独立 peer 上）`;
}

/** Human-readable explanation for a ChainBank ladderSkipped code. */
export function formatLadderSkipReason(code) {
  if (!code) return '';
  switch (String(code)) {
    case 'MIN_HUMANS': return '参赛真人不足 2 人，仅结算积分奖池不计天梯分';
    case 'BOT_OR_DRAW': return '机器人夺冠或平局，仅结算积分奖池不计天梯分';
    case 'MIN_MATCH_DURATION': return '对局时长未达天梯防刷最短时长，仅结算积分奖池不计天梯分';
    case 'LADDER_DISABLED': return '天梯功能未开启，仅结算积分奖池';
    case 'LADDER_ERROR': return '天梯写入失败（积分奖池已正常结算，不影响派奖）';
    default: return `天梯未计分（${String(code)}）`;
  }
}

/** Pure banner model for anomaly red banner + progress/stall/continuation banner. */
export function chainBannerModel(s) {
  const cs = (s && s.chainStatus) || {};
  const anomalyText = cs.anomaly
    ? '⚠ 链状态异常分歧告警（anomaly）：确认区块与本地重算不一致，已标记异常/审计，请勿视为正常对局'
    : null;
  let statusText = null;
  let statusKind = 'info';
  if (cs.phaseLabel === 'preparing' || (s && s.phaseLabel === 'preparing')) {
    const x = Number.isInteger(cs.feeSignedCount) ? cs.feeSignedCount : 0;
    const R = Number.isInteger(cs.feeRequiredCount) ? cs.feeRequiredCount : 0;
    const y = Number.isInteger(cs.minerKeyCount) ? cs.minerKeyCount : 0;
    statusText = `链准备中 · fee 签名 ${x}/${R} · 矿工就绪 ${y}/4${cs.prepareReason ? `（${cs.prepareReason}）` : ''}`;
    statusKind = cs.prepareReason ? 'warn' : 'info';
  } else if (cs.continuing) {
    statusText = '触发委员会续链（本金与奖池安全结转）…';
    statusKind = 'warn';
  } else if (cs.needsSync || cs.stalled) {
    statusText = '共识窗口超时，正在自动同步/恢复…';
    statusKind = 'warn';
  }
  return { anomalyText, statusText, statusKind };
}

export function formatChainHudTitleTooltip(chainStatus, mode, chainAccount = null) {
  const base = formatChainFaultDomainTooltip(chainStatus, mode);
  const bal = chainAccount && chainAccount.balance !== undefined && chainAccount.balance !== null
    ? String(chainAccount.balance) : null;
  return bal !== null ? `${base} · 我的积分余额 ${bal} 积分` : base;
}

/** Pure view model for the ChainBank settlement detail card. */
export function chainSettlementViewModel(s, app) {
  const info = (s && s.settlementInfo) || (s && s.chainStatus && s.chainStatus.settlement) || null;
  if (!info || typeof info !== 'object') return null;
  const result = Number(info.result !== undefined ? info.result : 0);
  const resultLabel = result === 0 ? '正常结算' : result === 1 ? '审计冻结结算' : result === 2 ? '平局结算' : '已结算';
  const title = `ChainBank 结算明细 · ${resultLabel}`;
  const humanRows = (Array.isArray(info.humanPayouts) ? info.humanPayouts : []).map((r) => ({
    name: String(r.name || `玩家${(r.seat ?? 0) + 1}`),
    amount: String(r.amount ?? '0'),
    label: `${r.name || '玩家'}${result === 0 && info.winnerSeat === r.seat ? ' 🏆' : ''}：${r.amount ?? '0'} 积分`,
  }));
  const minerRows = (Array.isArray(info.minerRewards) ? info.minerRewards : []).map((r) => ({
    minerId: r.minerId,
    amount: String(r.amount ?? '0'),
    label: `矿工 ${r.minerId}（${r.epochs ?? 0} epoch）${result === 1 ? ' [冻结未入账]' : ''}：${r.amount ?? '0'} 积分`,
  }));
  const feeText = `平台手续费（feeCreate）：${info.platformFee !== undefined && info.platformFee !== null ? info.platformFee : '0'} 积分`;
  const ladderText = info.ladderRecorded
    ? '天梯积分：已计入（同一 rootMatchId 幂等只记一次）'
    : `天梯积分：未计入 — ${formatLadderSkipReason(info.ladderSkipped) || '本局不满足天梯计分条件'}`;
  const before = info.balanceBefore !== undefined && info.balanceBefore !== null ? String(info.balanceBefore) : null;
  const after = info.balanceAfter !== undefined && info.balanceAfter !== null ? String(info.balanceAfter)
    : (app && app.chainAccount && app.chainAccount.balance !== undefined && app.chainAccount.balance !== null ? String(app.chainAccount.balance) : null);
  let delta = info.balanceDelta !== undefined && info.balanceDelta !== null ? String(info.balanceDelta) : null;
  if (delta === null && before !== null && after !== null) {
    try { delta = (BigInt(after) - BigInt(before)).toString(); } catch { delta = null; }
  }
  let balanceText = '';
  if (before !== null && after !== null) {
    const deltaLabel = delta !== null && delta !== '0' ? (delta.startsWith('-') ? delta : `+${delta}`) : (delta || '0');
    balanceText = `我的积分余额：${before} → ${after}（${deltaLabel}）`;
  } else if (after !== null) {
    balanceText = `我的当前积分余额：${after} 积分`;
  }
  return { title, resultLabel, humanRows, minerRows, feeText, ladderText, balanceText };
}

/** Render chain-native anomaly/status banners and settlement detail card (textContent / h only). */
export function renderChainStatusExtras(app, els) {
  if (!app || !els) return;
  const s = app.session;
  if (!s || !s.isChainNative) {
    for (const key of ['chainAnomalyBanner', 'chainStatusBanner', 'chainSettlementCard']) {
      const el = els[key];
      if (el && el.classList) el.classList.add('hidden');
    }
    return;
  }
  const model = chainBannerModel(s);
  const anomEl = els.chainAnomalyBanner;
  if (anomEl) {
    anomEl.classList.toggle('hidden', !model.anomalyText);
    anomEl.textContent = model.anomalyText || '';
  }
  if (els.chainNativeHud && typeof els.chainNativeHud.setAttribute === 'function') {
    els.chainNativeHud.setAttribute('title', formatChainHudTitleTooltip(s.chainStatus || {}, s.mode, app.chainAccount || null));
  }
  const statusEl = els.chainStatusBanner;
  if (statusEl) {
    statusEl.classList.toggle('hidden', !model.statusText);
    statusEl.classList.toggle('warn', model.statusKind === 'warn');
    statusEl.classList.toggle('info', model.statusKind !== 'warn');
    statusEl.textContent = model.statusText || '';
  }
  const card = els.chainSettlementCard;
  if (card) {
    const vm = chainSettlementViewModel(s, app);
    if (!vm) {
      card.classList.add('hidden');
      card.replaceChildren();
    } else {
      card.classList.remove('hidden');
      card.replaceChildren(
        h('div', { class: 'chain-settlement-title' }, vm.title),
        h('div', { class: 'chain-settlement-sub' }, '真人玩家派奖/退回明细'),
        ...vm.humanRows.map((r) => h('div', { class: 'chain-settlement-row' }, r.label)),
        h('div', { class: 'chain-settlement-sub' }, '矿工出块奖励'),
        ...vm.minerRows.map((r) => h('div', { class: 'chain-settlement-row' }, r.label)),
        h('div', { class: 'chain-settlement-meta' }, vm.feeText),
        h('div', { class: 'chain-settlement-meta' }, vm.ladderText),
        vm.balanceText ? h('div', { class: 'chain-settlement-meta' }, vm.balanceText) : null
      );
    }
  }
}

/** Idempotently refresh the chain-native HUD element (safe with plain textContent). */
function renderChainNativeHud(els, s) {
  const hud = els && els.chainNativeHud;
  if (!hud) return;
  if (!s || !s.isChainNative) {
    hud.classList.add('hidden');
    return;
  }
  const cs = s.chainStatus || {};
  hud.classList.remove('hidden');
  hud.classList.toggle('preparing', cs.phaseLabel === 'preparing');
  hud.classList.toggle('settled', !!cs.bankSettled);
  if (typeof hud.setAttribute === 'function') hud.setAttribute('title', formatChainFaultDomainTooltip(cs, s.mode));
  hud.textContent = formatChainNativeHud(cs, s.mode);
}

/** Maps authoritative game events to synthesized sounds. */
export function playEventSfx(app, events) {
  if (!Array.isArray(events)) return;
  for (const ev of events) {
    if (!ev || !ev.type) continue;
    switch (ev.type) {
      case 'roll': app.sfx.play('dice'); break;
      case 'coins':
        if (ev.delta > 0) app.sfx.play('coin');
        else if (ev.reason === 'buy') app.sfx.play('buy');
        break;
      case 'itemUsed':
      case 'itemGain':
      case 'itemBought':
      case 'itemStolen': app.sfx.play('item'); break;
      case 'trap':
      case 'trapPlaced':
      case 'cursed':
      case 'frozen':
      case 'skip':
      case 'turnSkipped': app.sfx.play('bad'); break;
      case 'shieldBlocked': app.sfx.play('shield'); break;
      case 'swap': app.sfx.play('warp'); break;
      case 'eventCard': app.sfx.play('event'); break;
      case 'minigameStart': app.sfx.play('start'); break;
      case 'minigameEnd': app.sfx.play('result'); break;
      case 'gameOver': app.sfx.play('win'); break;
      default: break;
    }
  }
  handleFxEvents(app, events);
}

/** Index of a player's card in the side panel (used to anchor floating text). */
function playerCard(app, playerId) {
  const st = app.session ? app.session.state : null;
  const els = app.partyEls;
  if (!st || !els || !els.players) return null;
  const idx = st.players.findIndex((p) => p.id === playerId);
  if (idx < 0) return null;
  const card = els.players.children[idx];
  return card instanceof HTMLElement ? card : null;
}

/**
 * Visual reactions for authoritative events: dice cube, coin floaters, trap shake,
 * item pops, minigame flash and the winner burst. Sound is handled separately so
 * muted players still see what happened.
 */
export function handleFxEvents(app, events) {
  if (!Array.isArray(events) || !app.partyEls || app.replay) return;
  const els = app.partyEls;
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  for (const ev of events) {
    if (!ev || !ev.type) continue;
    switch (ev.type) {
      case 'roll':
        rollDice(els.fxLayer, ev.dice, { bonus: Number(ev.bonus) || 0, steps: Number(ev.steps) || 0 });
        pulseOnce(els.round, 'fx-pulse', 900);
        break;
      case 'coins': {
        const delta = Number(ev.delta) || 0;
        if (!delta) break;
        const card = playerCard(app, ev.playerId);
        floatText(card || els.players, `${delta > 0 ? '+' : ''}${delta} 🪙`, { tone: delta > 0 ? 'gold' : 'bad' });
        if (delta < 0 && card) shake(card, { amp: 5, duration: 320 });
        break;
      }
      case 'trap':
      case 'trapPlaced':
      case 'cursed':
      case 'frozen':
      case 'skip':
      case 'turnSkipped':
        app._boardShake = { t0: now, amp: 10 };
        break;
      case 'swap':
        app._boardShake = { t0: now, amp: 5 };
        break;
      case 'itemUsed':
      case 'itemStolen': {
        const card = playerCard(app, ev.playerId);
        if (card) pulseOnce(card, 'fx-pop', 460);
        break;
      }
      case 'itemGain':
      case 'itemBought': {
        const card = playerCard(app, ev.playerId);
        if (card) floatText(card, '🎁', { tone: 'cool', dy: -40 });
        break;
      }
      case 'minigameStart':
        pulseOnce(els.boardCanvas, 'fx-flash', 620);
        break;
      case 'gameOver':
        burstWinner(app);
        break;
      default: break;
    }
  }
}

/** Confetti + trophy pop, fired once per winning state. */
function burstWinner(app) {
  const els = app.partyEls;
  if (!els || !els.winnerOverlay) return;
  const st = app.session ? app.session.state : null;
  const res = app.session ? app.session.mgResult : null;
  const key = String((res && res.winnerId) || (st && st.winnerId) || 'winner');
  if (app._winnerBurstKey === key) return;
  app._winnerBurstKey = key;
  confetti({ count: 150, duration: 2800 });
}

export function soundButton(app) {
  return h('button', {
    class: 'btn small sound-btn', id: 'btn-sound', type: 'button',
    'aria-label': '音效开关', 'aria-pressed': String(!app.sfx.muted),
    onclick: () => toggleSound(app, app.partyEls ? app.partyEls.soundBtn : null),
  }, app.sfx.muted ? '🔇' : '🔊');
}

export function toggleSound(app, btn) {
  const muted = app.sfx.toggleMuted();
  if (btn) {
    btn.textContent = muted ? '🔇' : '🔊';
    btn.setAttribute('aria-pressed', String(!muted));
  }
  app.toast(muted ? '音效已关闭' : '音效已开启');
}

export function touchBtn(app, label, code, touch, aria, extra = '') {
  const btn = h('button', {
    type: 'button',
    class: `touch-btn ${extra}`.trim(),
    'aria-label': aria,
    'data-touch': touch,
  }, label);
  const press = (e) => {
    e.preventDefault();
    try { btn.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    btn.classList.add('pressed');
    app.input.pressVirtual(code);
  };
  const release = () => {
    btn.classList.remove('pressed');
    app.input.releaseVirtual(code);
  };
  btn.addEventListener('pointerdown', press);
  btn.addEventListener('pointerup', release);
  btn.addEventListener('pointercancel', release);
  btn.addEventListener('lostpointercapture', release);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  return btn;
}

/** Virtual D-pad + action button for touch devices (controls local P1 scheme: WASD + Space). */
export function touchControls(app) {
  return h('div', { class: 'touch-controls', id: 'touch-controls' },
    h('div', { class: 'touch-dpad' },
      touchBtn(app, '▲', 'KeyW', 'up', '上'),
      touchBtn(app, '◀', 'KeyA', 'left', '左'),
      touchBtn(app, '▼', 'KeyS', 'down', '下'),
      touchBtn(app, '▶', 'KeyD', 'right', '右'),
    ),
    h('div', { class: 'touch-action-wrap' },
      h('span', { class: 'touch-label muted small' }, 'P1 操作'),
      touchBtn(app, 'A', 'Space', 'action', '确认', 'big'),
    )
  );
}

export function showParty(app, session) {
  app._setScreen('party');
  app.pendingTarget = null;
  const boardCanvas = h('canvas', { id: 'board-canvas', class: 'board-canvas', width: BOARD_W, height: BOARD_H });
  const mgCanvas = h('canvas', { id: 'mg-canvas', class: 'mg-canvas', width: MG_W, height: MG_H });
  const mgOverlay = h('div', { class: 'mg-overlay hidden', id: 'mg-overlay' },
    h('div', { class: 'mg-head' },
      h('div', { class: 'mg-title', id: 'mg-title' }),
      h('div', { class: 'mg-timer', id: 'mg-timer' })
    ),
    mgCanvas,
    h('div', { class: 'mg-hint', id: 'mg-hint' })
  );
  const resultOverlay = h('div', { class: 'overlay hidden', id: 'result-overlay' });
  const winnerOverlay = h('div', { class: 'overlay winner hidden', id: 'winner-overlay' });
  // Transient layer for the dice cube / landing bursts — sits above the canvas,
  // never intercepts pointer events (CSS `pointer-events: none`).
  const fxLayer = h('div', { class: 'dice-layer', id: 'dice-layer', 'aria-hidden': 'true' });
  const soundBtn = soundButton(app);
  const chainNativeHud = h('div', { id: 'chain-native-hud', class: 'chain-native-hud hidden', 'aria-live': 'polite' });
  const chainAnomalyBanner = h('div', { id: 'chain-anomaly-banner', class: 'chain-banner danger hidden', role: 'alert' });
  const chainStatusBanner = h('div', { id: 'chain-status-banner', class: 'chain-banner info hidden', 'aria-live': 'polite' });
  const chainSettlementCard = h('div', { id: 'chain-settlement-card', class: 'chain-settlement-card hidden' });
  const replayBtn = h('button', {
    class: 'btn small', id: 'btn-replay', type: 'button', title: '观看本局回放',
    onclick: () => app._openReplay(),
  }, '🎬 回放');
  const replayBar = h('div', { class: 'replay-bar hidden', id: 'replay-bar' },
    h('button', { class: 'btn small', id: 'replay-prev', type: 'button', onclick: () => app._replayStep(-1) }, '⏮'),
    h('button', { class: 'btn small primary', id: 'replay-play', type: 'button', onclick: () => app._replayToggle() }, '▶ 播放'),
    h('button', { class: 'btn small', id: 'replay-next', type: 'button', onclick: () => app._replayStep(1) }, '⏭'),
    h('span', { class: 'replay-info', id: 'replay-info' }),
    h('button', { class: 'btn small', id: 'replay-export', type: 'button', title: '导出回放 JSON', onclick: () => app.exportReplay() }, '⬇ 导出'),
    h('button', { class: 'btn small', id: 'replay-exit', type: 'button', onclick: () => app._exitReplay() }, '退出回放')
  );
  const screen = h('div', { class: 'party-screen' },
    h('header', { class: 'party-top' },
      h('button', { class: 'btn small', onclick: () => app._exitParty() }, '← 离开'),
      h('div', { class: 'party-title', id: 'party-title' }, '💥 揍击派对'),
      h('div', { class: 'party-round', id: 'party-round' }),
      chainStatusEl(),
      replayBtn,
      soundBtn
    ),
    chainNativeHud,
    chainAnomalyBanner,
    chainStatusBanner,
    chainSettlementCard,
    h('div', { class: 'party-main' },
      h('aside', { class: 'players-panel', id: 'players-panel' }),
      h('section', { class: 'stage' },
        h('div', { class: 'board-wrap' }, boardCanvas, fxLayer, mgOverlay, resultOverlay, winnerOverlay),
        replayBar,
        h('div', { class: 'action-panel', id: 'action-panel' }),
        touchControls(app)
      )
    )
  );
  mountScreen(app, screen);
  app.replay = null;
  // Board animation bookkeeping: previous seat positions drive hop interpolation.
  app._boardFx = { moves: {}, landings: [] };
  app._boardShake = null;
  app._fxPrev = null;
  app._playersSig = '';
  app._winnerBurstKey = '';
  app._mgShownKey = '';
  app.partyEls = {
    title: screen.querySelector('#party-title'),
    round: screen.querySelector('#party-round'),
    soundBtn,
    chainNativeHud,
    chainAnomalyBanner,
    chainStatusBanner,
    chainSettlementCard,
    players: screen.querySelector('#players-panel'),
    action: screen.querySelector('#action-panel'),
    boardCanvas,
    boardCtx: boardCanvas.getContext('2d'),
    fxLayer,
    mgOverlay,
    mgCanvas,
    mgCtx: mgCanvas.getContext('2d'),
    mgTitle: screen.querySelector('#mg-title'),
    mgTimer: screen.querySelector('#mg-timer'),
    mgHint: screen.querySelector('#mg-hint'),
    resultOverlay,
    winnerOverlay,
    replayBar,
    replayPrev: screen.querySelector('#replay-prev'),
    replayPlay: screen.querySelector('#replay-play'),
    replayNext: screen.querySelector('#replay-next'),
    replayInfo: screen.querySelector('#replay-info'),
  };
  renderPartyChrome(app);
  staggerIn(screen, '.pcard', { step: 60, max: 420 });
  startPartyLoop(app);
}

export function exitParty(app) {
  if (app.session && app.session.mode === 'local') app._leaveLocal();
  else if (app.session && app.session.mode === 'replay') app.showHome();
  else app.leaveRoom();
}

export function startPartyLoop(app) {
  if (app.partyRaf) cancelAnimationFrame(app.partyRaf);
  // Paint once synchronously before the first rAF: the canvas must never be
  // blank between mount and the first animation frame (a screen reader, a slow
  // device or a headless checker that samples pixels right after mount would
  // otherwise read an empty canvas).
  const els0 = app.partyEls;
  if (els0 && app.screen === 'party' && app.session && !app.replay) {
    els0.boardCanvas.classList.remove('dim');
    drawBoard(els0.boardCtx, app.session.state, { t: 0, nowMs: 0, fx: app._boardFx, shake: null });
  }
  const loop = (ts) => {
    if (app.screen !== 'party' || !app.session) return;
    const s = app.session;
    const els = app.partyEls;
    if (!els) return;
    const st = s.state;
    const mg = s.mg;
    if (app.replay) {
      const rp = app.replay;
      if (!rp.lastTs) rp.lastTs = ts;
      if (rp.playing && ts - rp.lastTs >= 650) {
        rp.lastTs = ts;
        if (rp.idx < rp.frames.length - 1) rp.idx += 1;
        if (rp.idx >= rp.frames.length - 1) rp.playing = false;
        app._syncReplayBar();
      }
      const frame = rp.frames[rp.idx];
      els.mgOverlay.classList.add('hidden');
      els.boardCanvas.classList.remove('dim');
      app._fxPrev = null;
      if (frame) drawBoard(els.boardCtx, frame.state, { t: ts / 1000, replay: true });
      app.partyRaf = requestAnimationFrame(loop);
      return;
    }
    if (mg) {
      els.mgOverlay.classList.remove('hidden');
      els.boardCanvas.classList.add('dim');
      const mgOpenKey = `${mg.id || 'mg'}#${mg.index || 0}`;
      if (app._mgShownKey !== mgOpenKey) {
        app._mgShownKey = mgOpenKey;
        pulseOnce(els.mgOverlay, 'mg-enter', 760);
      }
      const meta = mg.meta || (mg.id && MINIGAMES[mg.id]) || null;
      els.mgTitle.textContent = meta ? `${meta.icon || '🎮'} ${meta.name}` : (mg.id || '小游戏');
      let timerText = '';
      if (mg.snapshot && meta) {
        const total = meta.durationMs / 1000;
        const left = Math.max(0, total - (mg.snapshot.t || 0));
        timerText = `⏱ ${left.toFixed(1)}s`;
      }
      els.mgTimer.textContent = timerText;
      // Countdown ticks for the final 5 seconds of a minigame.
      if (meta && mg.snapshot) {
        const mgKey = `${mg.id}#${mg.index}`;
        if (mgKey !== app._mgTickKey) { app._mgTickKey = mgKey; app._lastTickSec = -1; }
        const left = Math.max(0, meta.durationMs / 1000 - (mg.snapshot.t || 0));
        const sec = Math.ceil(left);
        if (left > 0 && left <= 5 && sec !== app._lastTickSec) {
          app._lastTickSec = sec;
          app.sfx.play('tick');
        }
      }
      els.mgHint.textContent = meta ? `${meta.desc || ''} ｜ 操作：${meta.controls || ''}` : '';
      drawMinigame(els.mgCtx, mg, st, { t: ts / 1000 });
      if (s.mode === 'guest' && !s.isChainNative && st) {
        const meP = st.players.find((p) => p.id === s.myPeerId);
        if (meP && !meP.isBot) {
          const inp = app.input.inputFor(0);
          const key = (inp.left ? 'L' : '') + (inp.right ? 'R' : '') + (inp.up ? 'U' : '') + (inp.down ? 'D' : '') + (inp.action ? 'A' : '');
          const changed = key !== app._lastMgKey;
          if (key || changed) {
            // edge changes bypass the 45ms throttle so a quick release is never dropped
            if (s.sendMgInput(inp, ts, changed)) app._lastMgKey = key;
          }
        }
      } else {
        app._lastMgKey = '';
      }
    } else {
      app._lastMgKey = '';
      app._mgTickKey = '';
      app._lastTickSec = -1;
      app._mgShownKey = '';
      els.mgOverlay.classList.add('hidden');
      els.boardCanvas.classList.remove('dim');
      syncBoardFx(app, st, ts);
      drawBoard(els.boardCtx, st, {
        t: ts / 1000,
        nowMs: ts,
        fx: app._boardFx,
        shake: app._boardShake,
      });
    }
    if (app.chainMode && (!app._lastChainUiTs || ts - app._lastChainUiTs >= 500)) {
      app._lastChainUiTs = ts;
      app._renderChainStatus();
    }
    app.partyRaf = requestAnimationFrame(loop);
  };
  app.partyRaf = requestAnimationFrame(loop);
}

/**
 * Diffs seat positions between frames and turns each change into a timed hop so the
 * renderer can interpolate instead of teleporting tokens. Runs every frame (cheap:
 * one pass over ≤8 seats) and is kept outside `drawBoard` so replay stays static.
 */
export function syncBoardFx(app, st, ts) {
  if (!st || !Array.isArray(st.players)) return;
  const fx = app._boardFx || (app._boardFx = { moves: {}, landings: [] });
  const tiles = st.board && Array.isArray(st.board.tiles) ? st.board.tiles.length : 0;
  const prev = app._fxPrev;
  const ids = st.players.map((p) => p.id).join('|');
  if (!prev || prev.ids !== ids || !tiles) {
    app._fxPrev = { ids, pos: st.players.map((p) => p.pos) };
    fx.moves = {};
    return;
  }
  st.players.forEach((p, i) => {
    const before = prev.pos[i];
    if (!Number.isFinite(before) || before === p.pos) return;
    const steps = moveSteps(before, p.pos, tiles);
    if (!steps) return;
    const dur = Math.min(760, 120 + steps * 90);
    fx.moves[i] = { from: before, to: p.pos, steps, t0: ts, dur };
    fx.landings.push({ seat: i, pos: p.pos, t0: ts + dur });
  });
  app._fxPrev = { ids, pos: st.players.map((p) => p.pos) };
  if (app._boardShake && ts - app._boardShake.t0 > 900) app._boardShake = null;
  fx.landings = fx.landings.filter((l) => ts - l.t0 < 1600);
}

export function renderPartyChrome(app) {
  const s = app.session;
  const els = app.partyEls;
  if (!s || !els) return;
  renderChainNativeHud(els, s);
  renderChainStatusExtras(app, els);
  const st = s.state;
  if (!st) {
    els.title.textContent = '💥 揍击派对 · 等待同步…';
    els.round.textContent = '';
    app._renderChainStatus();
    return;
  }
  const spectator = (s.mode === 'guest' || s.mode === 'host') && !st.players.some((p) => p.id === s.myPeerId);
  const modeLabel = (s.mode === 'local' ? '本地同屏' : s.mode === 'replay' ? '回放' : s.mode === 'host' ? '线上 · 房主' : spectator ? '线上 · 观战' : '线上 · 玩家')
    + (s.isChainNative ? ' · ⛓ 链原生' : '');
  const boardName = st.board ? (BOARD_NAMES[st.board.id] || st.board.id) : '';
  els.title.textContent = `💥 揍击派对 · ${boardName} · ${modeLabel}${spectator ? ' 👁' : ''}`;
  els.round.textContent = st.phase === 'playing' ? `第 ${st.round} 轮` : st.phase === 'finished' ? '🏁 游戏结束' : '';
  renderPlayers(app, st);
  renderAction(app);
  renderOverlays(app);
  app._renderChainStatus();
}

export function renderPlayers(app, st) {
  const els = app.partyEls;
  if (!els) return;
  const controlled = app.session.controlledIds();
  const box = els.players;
  const sig = st.players.map((p) => p.id).join('|');
  const isNewSet = app._playersSig !== sig;
  app._playersSig = sig;
  box.replaceChildren();
  st.players.forEach((p, i) => {
    const color = PLAYER_COLORS[i % PLAYER_COLORS.length];
    const isCur = st.phase === 'playing' && st.currentSeat === i;
    const card = h('div', {
      class: 'pcard' + (isCur ? ' current' : '') + (p.id === st.winnerId ? ' winner' : ''),
      style: { '--c': color },
    },
      h('div', { class: 'pcard-top' },
        h('span', { class: 'pdot' }, p.isBot ? '🤖' : String(p.name || '?').slice(0, 1)),
        h('span', { class: 'pname' }, p.name + (controlled.has(p.id) ? ' ★' : '')),
        h('span', { class: 'pseat' }, '#' + (i + 1))
      ),
      h('div', { class: 'pstats' },
        h('span', { title: '奖杯' }, '🏆 ' + p.trophies),
        h('span', { title: '金币' }, '🪙 ' + p.coins),
        p.shield ? h('span', { title: '护盾生效中' }, '🛡️') : null,
        p.curse ? h('span', { title: '被诅咒：下次只能掷 1' }, '🧿') : null,
        p.skipTurns ? h('span', { title: '下回合暂停' }, '💤' + p.skipTurns) : null,
        p.bonusMove ? h('span', { title: '下次移动额外前进' }, '🚀' + p.bonusMove) : null
      ),
      h('div', { class: 'pitems' }, p.items.length
        ? p.items.map((id) => {
          const it = ITEMS[id];
          return h('span', { class: 'ichip', title: it ? `${it.name}：${it.desc}` : id }, it ? it.icon : '❔');
        })
        : h('span', { class: 'muted small' }, '无道具'))
    );
    box.appendChild(card);
  });
  // Entrance cascade only when the roster changes; per-turn changes just pop the
  // active card so the panel does not re-animate on every state tick.
  if (isNewSet) staggerIn(box, '.pcard', { step: 60, max: 420 });
  const seat = st.phase === 'playing' ? st.currentSeat : -1;
  if (seat >= 0 && app._curSeatFx !== seat) {
    app._curSeatFx = seat;
    const cur = box.children[seat];
    if (cur instanceof HTMLElement) pulseOnce(cur, 'fx-pop', 520);
  }
}

export function renderAction(app) {
  const s = app.session;
  const els = app.partyEls;
  if (!s || !els) return;
  const box = els.action;
  if (!box) return;
  const st = s.state;
  const key = st
    ? `${st.phase}|${st.round}|${st.currentSeat}|${st.turn ? st.turn.phase : ''}|${app.pendingTarget ? app.pendingTarget.itemId : ''}`
    : 'sync';
  const changed = app._actionKey !== key;
  app._actionKey = key;
  renderActionInto(app, s, st, box);
  // Only animate when the panel actually changes role (roll → shop → target …),
  // not on every state broadcast.
  if (changed) softIn(box, 'fx-soft-in', 300);
}

function renderActionInto(app, s, st, box) {
  box.replaceChildren();
  if (!st) { box.appendChild(h('div', { class: 'action-hint' }, '正在同步游戏状态…')); return; }
  if (app.replay) {
    box.appendChild(h('div', { class: 'action-hint' }, s.mode === 'replay'
      ? '🎬 正在查看导入的回放…请使用棋盘下方的回放控制条（退出回放返回首页）'
      : '🎬 正在回放本局…请使用棋盘下方的回放控制条'));
    return;
  }
  if (s.mode === 'replay') {
    box.appendChild(h('div', { class: 'action-hint' }, '🎬 回放已结束，点击「播放」重新观看或「退出回放」返回首页'));
    return;
  }
  const controlled = s.controlledIds();
  const cur = st.players[st.currentSeat];
  if ((s.mode === 'guest' || s.mode === 'host') && !st.players.some((p) => p.id === s.myPeerId)) {
    box.appendChild(h('div', { class: 'action-hint spectator-hint' }, '👁 观战中：你正在观看本局，房主开始下一局后自动加入。'));
    if (cur) {
      box.appendChild(h('div', { class: 'muted small' },
        `第 ${st.round} 轮 · 轮到 ${cur.name}${st.turn.phase === 'minigame' ? ' · 🎮 小游戏进行中' : ''}${st.phase === 'finished' ? ' · 🏁 已结束' : ''}`));
    }
    return;
  }
  if (st.phase === 'finished') {
    box.appendChild(h('div', { class: 'action-hint' }, '🏁 游戏已结束'));
    return;
  }
  if (st.turn.phase === 'minigame') {
    box.appendChild(h('div', { class: 'action-hint' }, '🎮 小游戏进行中，使用你的键位操作！'));
    return;
  }
  if (!cur) return;
  const mine = controlled.has(cur.id) && !cur.isBot;
  if (!mine) {
    box.appendChild(h('div', { class: 'action-hint' }, cur.isBot ? `🤖 ${cur.name} 正在思考…` : `⏳ 等待 ${cur.name} 行动…`));
    if (cur.items.length) {
      box.appendChild(h('div', { class: 'muted small' }, '持有道具：' + cur.items.map((id) => (ITEMS[id] ? `${ITEMS[id].icon}${ITEMS[id].name}` : id)).join('、')));
    }
    return;
  }
  if (st.turn.phase === 'shop') {
    box.appendChild(h('div', { class: 'turn-banner' }, `🛒 ${cur.name} 的道具商店（金币 ${cur.coins}，背包 ${cur.items.length}/3）`));
    const grid = h('div', { class: 'shop-grid' });
    for (const id of ITEM_ORDER) {
      const it = ITEMS[id];
      const disabled = cur.coins < it.cost || cur.items.length >= 3;
      grid.appendChild(h('button', {
        class: 'shop-item', disabled,
        onclick: () => s.act('shopBuy', { itemId: id }),
      },
        h('span', { class: 'item-icon' }, it.icon),
        h('span', { class: 'item-name' }, `${it.name} · ${it.cost}🪙`),
        h('span', { class: 'item-desc' }, it.desc)
      ));
    }
    box.appendChild(grid);
    box.appendChild(h('div', { class: 'row gap' },
      h('button', { class: 'btn', onclick: () => s.act('shopBuy', { itemId: null }) }, '离开商店，继续回合 →')
    ));
    return;
  }
  if (st.turn.phase === 'roll') {
    box.appendChild(h('div', { class: 'turn-banner' }, `🎯 轮到 ${cur.name} 行动（第 ${st.round} 轮）`));
    if (app.pendingTarget) {
      const it = ITEMS[app.pendingTarget.itemId];
      const row = h('div', { class: 'target-row' },
        h('span', { class: 'target-label' }, `${it ? it.icon + it.name : '道具'} → 选择目标：`));
      for (const p of st.players) {
        if (p.id === cur.id) continue;
        row.appendChild(h('button', {
          class: 'btn small',
          onclick: () => {
            const t = app.pendingTarget;
            app.pendingTarget = null;
            if (t) app.session.act('useItem', { itemId: t.itemId, targetId: p.id });
            app._renderAction();
          },
        }, p.name + (p.shield ? ' 🛡️' : '')));
      }
      row.appendChild(h('button', { class: 'btn small', onclick: () => { app.pendingTarget = null; app._renderAction(); } }, '取消'));
      box.appendChild(row);
      return;
    }
    box.appendChild(h('div', { class: 'row gap wrap' },
      h('button', {
        class: 'btn primary big', onclick: () => { app.pendingTarget = null; s.act('roll'); },
      }, '🎲 掷骰子')
    ));
    if (!st.turn.itemUsed && cur.items.length) {
      const row = h('div', { class: 'item-row' });
      cur.items.forEach((id) => {
        const it = ITEMS[id];
        if (!it) return;
        row.appendChild(h('button', {
          class: 'item-btn', title: it.desc,
          onclick: () => app._onPickItem(it),
        },
          h('span', { class: 'item-icon' }, it.icon),
          h('span', { class: 'item-name' }, it.name),
          h('span', { class: 'item-desc' }, it.desc)
        ));
      });
      box.appendChild(h('div', { class: 'item-list' },
        h('div', { class: 'muted small' }, '使用道具（每回合限 1 次，掷骰前使用）：'),
        row
      ));
    }
    return;
  }
  box.appendChild(h('div', { class: 'action-hint' }, '结算中…'));
}

export function onPickItem(app, it) {
  const s = app.session;
  if (!s) return;
  if (it.target === 'other') {
    app.pendingTarget = { itemId: it.id };
    app._renderAction();
    return;
  }
  app.pendingTarget = null;
  s.act('useItem', { itemId: it.id });
}

/** Ladder settlement block for the winner overlay (online host/guest only). */
function ladderResultBlock(app, st, mode) {
  if (mode !== 'host' && mode !== 'guest') return null;
  const res = app.ladderResult;
  if (res && Array.isArray(res.results)) {
    const peers = (app.lobby && app.lobby.peers) || [];
    const rows = res.results.map((r) => {
      const peer = peers.find((p) => p.playerId === r.playerId);
      const seat = peer ? st.players.find((p) => p.id === peer.peerId) : null;
      const name = seat ? seat.name : r.name;
      const tier = r.tier || { icon: '🥉', name: '青铜' };
      return h('div', { class: 'ladder-result-row' + (r.isWinner ? ' winner' : '') },
        h('span', { class: 'lr-name' }, name + (r.isWinner ? ' 🏆' : '')),
        h('span', { class: 'lr-delta' }, r.delta > 0 ? `+${r.delta}` : '+0'),
        h('span', { class: 'lr-total' }, `${tier.icon} ${r.points} 分${r.rank ? ` · #${r.rank}` : ''}`)
      );
    });
    const meRow = res.results.find((r) => r.playerId === app.me.playerId);
    const title = meRow && meRow.isWinner ? `🏅 天梯积分 +${meRow.delta}` : '🏅 天梯积分结算';
    return h('div', { class: 'ladder-result' },
      h('div', { class: 'ladder-result-title' }, title),
      ...rows
    );
  }
  const rep = app._ladderReport;
  if (mode === 'host' && rep) {
    if (rep.status === 'pending') return h('div', { class: 'ladder-result pending muted small' }, '正在结算天梯积分…');
    if (rep.status === 'error') return h('div', { class: 'ladder-result pending muted small' }, '天梯积分暂未结算');
  }
  return null;
}

export function renderOverlays(app) {
  const s = app.session;
  const els = app.partyEls;
  if (!s || !els) return;
  const st = s.state;
  if (app.replay) {
    els.winnerOverlay.classList.add('hidden');
    els.resultOverlay.classList.add('hidden');
    return;
  }
  const res = s.mgResult;
  const showWinner = !!(res && res.finished) || !!(st && st.phase === 'finished' && st.winnerId && !res);
  const showResult = !!(res && !res.finished);
  els.winnerOverlay.classList.toggle('hidden', !showWinner);
  els.resultOverlay.classList.toggle('hidden', !showResult);
  if (showWinner) burstWinner(app);
  if (showWinner) {
    const winnerId = res && res.winnerId ? res.winnerId : st.winnerId;
    const wp = st.players.find((p) => p.id === winnerId);
    const btns = [];
    if (s.mode === 'local') {
      btns.push(h('button', { class: 'btn primary', onclick: () => app._launchLocal() }, '🔄 再来一局'));
      btns.push(h('button', { class: 'btn', onclick: () => app._leaveLocal() }, '返回主页'));
    } else if (s.mode === 'host') {
      btns.push(h('button', { class: 'btn primary', onclick: () => app._startOnlineGame() }, '🔄 再来一局'));
      btns.push(h('button', { class: 'btn', onclick: () => app.leaveRoom() }, '退出房间'));
    } else {
      btns.push(h('span', { class: 'muted small' }, '等待房主开始新一局…'));
      btns.push(h('button', { class: 'btn', onclick: () => app.leaveRoom() }, '退出房间'));
    }
    if (Array.isArray(s.replay) && s.replay.length > 1) {
      btns.push(h('button', { class: 'btn', id: 'btn-replay-win', onclick: () => app._openReplay() }, '🎬 观看回放'));
    }
    els.winnerOverlay.replaceChildren(
      h('div', { class: 'overlay-card winner-card' },
        h('div', { class: 'winner-trophy' }, '🏆'),
        h('h3', {}, `${wp ? wp.name : '冠军'} 获得最终胜利！`),
        h('p', { class: 'muted' }, wp ? `奖杯 ${wp.trophies} · 金币 ${wp.coins}` : ''),
        ladderResultBlock(app, st, s.mode),
        h('div', { class: 'row gap center' }, btns)
      )
    );
  }
  if (showResult) {
    els.resultOverlay.replaceChildren(
      h('div', { class: 'overlay-card' },
        h('h3', {}, `${res.icon || '🎮'} ${res.title} · 结算`),
        h('div', { class: 'result-list' }, (res.ranking || []).map((pid, i) => {
          const p = st.players.find((x) => x.id === pid);
          const rw = (res.rewards || []).find((r) => r.playerId === pid);
          return h('div', { class: 'result-row' + (i === 0 ? ' first' : '') },
            h('span', { class: 'rank' }, ['🥇', '🥈', '🥉'][i] || `#${i + 1}`),
            h('span', { class: 'rname' }, p ? p.name : pid),
            h('span', { class: 'reward' }, `${rw ? '+' + rw.coins + ' 🪙' : ''}${rw && rw.trophy ? ' +1 🏆' : ''}`)
          );
        })),
        h('button', { class: 'btn primary', onclick: () => s.act('dismissResult') }, '继续 ▶')
      )
    );
    const resKey = `${res.icon || ''}|${(res.ranking || []).join(',')}`;
    if (app._resultFxKey !== resKey) {
      app._resultFxKey = resKey;
      staggerIn(els.resultOverlay, '.result-row', { step: 90, max: 420 });
    }
  }
}