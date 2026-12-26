import { h } from './dom.js';
import { chainStatusEl } from './chain.js';
import { mountScreen, staggerIn } from './motion.js';
import { OnlineHostSession } from '../game/online-session.js';
import { BOARD_IDS } from '/shared/constants.js';

const BOARD_NAMES = { town: '欢乐小镇', volcano: '火山岛', candy: '糖果乐园', space: '太空站', pirate: '海盗湾' };
const CHAT_MAX = 80;

/**
 * Synchronous URL/storage gate mirroring `shouldUseChainParty()` so the lobby
 * can avoid loading the chain runtime on legacy `?chain=0` / `?chain=1` pages.
 */
function chainPartyDefaultEnabled() {
  try {
    const params = new URLSearchParams(typeof location !== 'undefined' && location ? String(location.search || '') : '');
    if (params.get('chain') === '1' || params.get('chain') === '0') return false;
    const st = typeof localStorage !== 'undefined' ? localStorage : null;
    if (st && typeof st.getItem === 'function' && st.getItem('pummel_chain_disabled') === '1') return false;
  } catch { return true; }
  return true;
}

export function pushChat(app, msg) {
  const entry = { from: msg.from || '', name: msg.name || '玩家', text: String(msg.text || '').slice(0, 200) };
  app.chat.push(entry);
  if (app.chat.length > CHAT_MAX) app.chat.shift();
  if (app.screen === 'lobby' && app.lobbyEls && app.lobbyEls.chatLog) {
    const log = app.lobbyEls.chatLog;
    // `chat-new` is only set on live arrivals so a full log re-render never
    // replays the entrance animation on every existing line.
    log.appendChild(h('div', { class: 'chat-line chat-new' + (entry.from && app.lobby && entry.from === app.lobby.peerId ? ' self' : '') },
      h('span', { class: 'chat-name' }, entry.name),
      h('span', { class: 'chat-text' }, '：' + entry.text)
    ));
    while (log.children.length > CHAT_MAX) log.firstChild.remove();
    log.scrollTop = log.scrollHeight;
  }
}

export function renderChatLog(app) {
  const els = app.lobbyEls;
  if (!els || !els.chatLog) return;
  const log = els.chatLog;
  log.replaceChildren();
  for (const entry of app.chat) {
    log.appendChild(h('div', { class: 'chat-line' + (app.lobby && entry.from === app.lobby.peerId ? ' self' : '') },
      h('span', { class: 'chat-name' }, entry.name),
      h('span', { class: 'chat-text' }, '：' + entry.text)
    ));
  }
  log.scrollTop = log.scrollHeight;
}

export function renderLobby(app) {
  const l = app.lobby;
  if (!l) return;
  app._setScreen('lobby');
  const peersBox = h('div', { id: 'lobby-peers', class: 'peer-list' });
  const actionsBox = h('div', { id: 'lobby-actions', class: 'lobby-actions' });
  const settingsBox = h('div', { id: 'lobby-settings', class: 'settings-box' });
  const chatLog = h('div', { id: 'chat-log', class: 'chat-log' });
  const chatInput = h('input', { id: 'chat-input', maxlength: 200, placeholder: '说点什么…', autocomplete: 'off' });
  const chatForm = h('form', {
    class: 'chat-form',
    onsubmit: (e) => {
      e.preventDefault();
      const text = chatInput.value.trim();
      if (!text) return;
      chatInput.value = '';
      if (!app.mesh || !app.lobby) return;
      if (app._isHost()) {
        const msg = { k: 'chat', from: l.peerId, name: l.name, text: text.slice(0, 200) };
        app.mesh.sendBroadcast(msg);
        pushChat(app, msg);
      } else if (app.mesh.hostPeerId) {
        app.mesh.sendTo(app.mesh.hostPeerId, { k: 'chat', text: text.slice(0, 200) });
      }
    },
  }, chatInput, h('button', { class: 'btn small', type: 'submit' }, '发送'));

  const screen = h('div', { class: 'lobby' },
    h('header', { class: 'lobby-head' },
      h('button', { class: 'btn small', onclick: () => leaveRoom(app) }, '← 离开房间'),
      h('div', { class: 'room-code' },
        h('span', { class: 'muted' }, '房间码'),
        h('span', { class: 'code' }, l.roomId),
        h('button', {
          class: 'btn small',
          onclick: async () => {
            const url = location.origin + location.pathname + '#room=' + l.roomId;
            try {
              await navigator.clipboard.writeText(url);
              app.toast('邀请链接已复制：' + url);
            } catch {
              app.toast('邀请链接：' + url);
            }
          },
        }, '复制邀请链接')
      ),
      chainStatusEl(),
      h('div', { class: 'muted small' }, l.room.name + (l.room.hasPassword ? ' · 🔒 密码房' : '') + (l.role === 'spectator' ? ' · 👁 观战中' : ''))
    ),
    h('div', { class: 'lobby-grid' },
      h('section', { class: 'card' },
        h('h2', {}, '👥 玩家'),
        peersBox,
        actionsBox
      ),
      h('section', { class: 'card' },
        h('h2', {}, '⚙️ 游戏设置'),
        settingsBox,
        h('p', { class: 'muted small' }, '规则：轮流掷骰沿棋盘前进，踩金币 / 道具箱 / 商店 / 事件 / 小游戏格；每轮结束进行小游戏，第一名 +1🏆；先拿够奖杯者获胜。')
      ),
      h('section', { class: 'card chat-card' },
        h('h2', {}, '💬 聊天'),
        chatLog,
        chatForm
      )
    )
  );
  mountScreen(app, screen);
  app.lobbyEls = { peers: peersBox, actions: actionsBox, settings: settingsBox, chatLog };
  renderLobbyPeers(app);
  renderLobbySettings(app);
  renderChatLog(app);
  app._renderChainStatus();
  staggerIn(screen.querySelector('.lobby-grid') || screen, '.card', { step: 80, max: 400 });
}

export function renderLobbySettings(app) {
  const l = app.lobby;
  const els = app.lobbyEls;
  if (!l || !els || !els.settings) return;
  const isHost = app._isHost();
  const boardSel = h('select', { disabled: !isHost, onchange: (e) => { l.settings.boardId = e.target.value; } },
    BOARD_IDS.map((id) => h('option', { value: id, selected: l.settings.boardId === id }, BOARD_NAMES[id] || id)));
  const trophySel = h('select', { disabled: !isHost, onchange: (e) => { l.settings.trophiesToWin = Number(e.target.value); } },
    [2, 3, 4, 5].map((v) => h('option', { value: v, selected: l.settings.trophiesToWin === v }, `${v} 座`)));
  // replaceChildren() stringifies non-Node arguments, so a conditional `null`
  // child would render as the literal text "null" (hosts saw a stray "null"
  // under the trophy select). Build the child list first and spread it.
  const children = [
    h('label', {}, '棋盘', boardSel),
    h('label', {}, '获胜奖杯', trophySel),
  ];
  if (!isHost) children.push(h('p', { class: 'muted small' }, '只有房主可以修改设置并开始游戏。'));
  els.settings.replaceChildren(...children);
}

/** Peers that occupy a player seat (explicit spectators do not). */
export function seatPeers(lobby) {
  return (lobby.peers || []).filter((p) => (p.role || 'player') !== 'spectator');
}

export function renderLobbyPeers(app) {
  const l = app.lobby;
  const els = app.lobbyEls;
  if (!l || !els || !els.peers) return;
  const isHost = app._isHost();
  const box = els.peers;
  box.replaceChildren();
  l.peers.forEach((p) => {
    const host = p.peerId === l.hostPeerId;
    const me = p.peerId === l.peerId;
    const spectator = p.role === 'spectator';
    box.appendChild(h('div', { class: 'peer-row' },
      h('span', { class: 'avatar' }, host ? '👑' : spectator ? '👁' : '🙂'),
      h('span', { class: 'peer-name' }, p.name + (me ? '（你）' : '')),
      host ? h('span', { class: 'badge' }, '房主') : null,
      spectator ? h('span', { class: 'badge' }, '观战') : null,
      (!me && isHost) ? h('button', {
        class: 'btn small danger',
        onclick: async () => {
          try { await app.api.kick(l.roomId, p.peerId); } catch (err) { app._apiError(err); }
        },
      }, '踢出') : null
    ));
  });
  for (let i = 0; i < l.botCount; i += 1) {
    box.appendChild(h('div', { class: 'peer-row bot' },
      h('span', { class: 'avatar' }, '🤖'),
      h('span', { class: 'peer-name' }, `机器人${i + 1}`),
      h('span', { class: 'badge' }, '电脑'),
      isHost ? h('button', {
        class: 'btn small danger',
        onclick: () => { l.botCount -= 1; renderLobbyPeers(app); },
      }, '移除') : null
    ));
  }
  const seats = seatPeers(l).length;
  const total = seats + l.botCount;
  if (app._peerCountFx !== box.children.length) {
    app._peerCountFx = box.children.length;
    staggerIn(box, '.peer-row', { step: 50, max: 320 });
  }
  const maxPeers = Math.min(l.room.maxPeers || 8, app.caps.maxPeers || 8);
  const actions = els.actions;
  actions.replaceChildren();
  if (isHost) {
    const canAddBot = total < maxPeers;
    actions.appendChild(h('div', { class: 'row gap wrap' },
      h('button', {
        class: 'btn small', disabled: !canAddBot,
        onclick: () => {
          if (seatPeers(l).length + l.botCount >= maxPeers) return;
          l.botCount += 1;
          renderLobbyPeers(app);
        },
      }, '＋ 添加机器人'),
      h('button', {
        class: 'btn primary', disabled: total < 2,
        onclick: () => startOnlineGame(app),
      }, `开始游戏（${total}/${maxPeers}）`)
    ));
    if (total < 2) actions.appendChild(h('p', { class: 'muted small' }, '至少需要 2 名玩家才能开始，可以添加机器人陪练。'));
    const allReady = h('p', { class: 'muted small' }, '好友可通过房间码或邀请链接加入；满员时可用「观战加入」旁观；点击开始后所有玩家进入游戏。');
    actions.appendChild(allReady);
  } else {
    actions.appendChild(h('p', { class: 'waiting-hint' }, l.role === 'spectator' ? '👁 观战中：等待房主开始游戏…' : '⏳ 等待房主开始游戏…'));
  }
  renderLobbySettings(app);
}

export async function startOnlineGame(app) {
  const l = app.lobby;
  if (!l || !app._isHost() || !app.mesh) return;
  const maxPeers = Math.min(l.room.maxPeers || 8, app.caps.maxPeers || 8);
  // Seats first, then explicit spectators auto-promoted while free seats remain (full rooms stay spectator).
  const ordered = [...seatPeers(l), ...l.peers.filter((p) => p.role === 'spectator')];
  const players = ordered.slice(0, maxPeers);
  const total = players.length + l.botCount;
  if (total < 2) { app.toast('至少需要 2 名玩家'); return; }
  app._teardownSession();
  if (chainPartyDefaultEnabled()) {
    let mod = null;
    try {
      mod = await import('../game/chain-party-session.js');
    } catch (err) {
      app.toast('链对局模块加载失败：' + (err && err.message ? err.message : err));
      return;
    }
    if (app.lobby !== l || !app._isHost() || !app.mesh) return;
    if (mod.shouldUseChainParty()) {
      try {
        const session = new mod.ChainPartySession({
          mode: 'host',
          mesh: app.mesh,
          myPeerId: l.peerId,
          peers: players,
          botCount: l.botCount,
          settings: { ...l.settings },
          getInput: (scheme) => app.input.inputFor(scheme),
          api: app.api,
          playerId: app.me ? app.me.playerId : null,
          playerSecret: app.me && app.me.secret ? app.me.secret : null,
          roomId: l.roomId,
          autoPrepare: true,
        });
        app._attachSession(session);
        app.showParty(session);
        app._patchResume({ inParty: true });
        return;
      } catch (err) {
        app.toast('链对局启动失败：' + (err && err.message ? err.message : err));
        return;
      }
    }
  }
  const session = new OnlineHostSession({
    mesh: app.mesh,
    myPeerId: l.peerId,
    peers: players,
    botCount: l.botCount,
    settings: { ...l.settings },
    getInput: (scheme) => app.input.inputFor(scheme),
    onInput: (entry) => app._recordChainPartyInput(entry),
  });
  app._attachSession(session);
  app.showParty(session);
  app._patchResume({ inParty: true });
}

export function endPartyToLobby(app, message) {
  app._teardownSession();
  app.pendingTarget = null;
  app._clearMigrateTimer();
  if (app._isHost()) app._patchResume({ inParty: false });
  if (!app.lobby) { app.showHome(); return; }
  if (app.screen !== 'lobby') {
    renderLobby(app);
  } else {
    renderLobbyPeers(app);
    renderLobbySettings(app);
  }
  if (message) app.toast(message);
}

export async function leaveRoom(app) {
  app._teardownSession();
  app._teardownMesh();
  app._resumeReq = null;
  app._clearMigrateTimer();
  app._clearResume();
  app.localCfg = null;
  app.lobby = null;
  app.pendingTarget = null;
  if (app.api.token) { try { await app.api.leave(); } catch { /* ignore */ } }
  app.api.setToken(null);
  app.showHome();
}

export function leaveToHome(app, message) {
  leaveRoom(app);
  if (message) app.toast(message);
}