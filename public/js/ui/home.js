import { h } from './dom.js';
import { mountScreen, staggerIn } from './motion.js';
import { LocalSession } from '../game/local-session.js';
import { SCHEME_LABELS } from '../game/input.js';
import { BOARD_IDS } from '/shared/constants.js';

/**
 * Synchronous URL/storage gate mirroring `shouldUseChainParty()` so legacy
 * `?chain=0` / `?chain=1` pages keep using LocalSession without loading chain code.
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
import { describeLadderRules } from '/shared/ladder.js';

const BOARD_NAMES = { town: '欢乐小镇', volcano: '火山岛', candy: '糖果乐园', space: '太空站', pirate: '海盗湾' };

/** Home screen: nickname, create/join room, spectator join, public room list, local hotseat. */
export function showHome(app) {
  app._teardownSession();
  app._teardownMesh();
  app.api.setToken(null);
  app.lobby = null;
  app.chat = [];
  app.pendingTarget = null;
  app._setScreen('home');

  const nick = h('input', {
    id: 'nick',
    maxlength: app.caps.identityNameMax || 19,
    value: app.me.name,
    placeholder: '输入昵称',
    oninput: () => { syncNick(); },
  });
  const roomName = h('input', { id: 'room-name', maxlength: app.caps.roomNameMaxLen || 40, placeholder: '例如：周五派对' });
  const roomPass = h('input', { id: 'room-pass', type: 'password', maxlength: 32, placeholder: '留空则无密码' });
  const roomMax = h('select', { id: 'room-max' }, Array.from({ length: 7 }, (_, i) => {
    const v = i + 2;
    return h('option', { value: v, selected: v === 8 }, `${v} 人`);
  }));
  const joinCode = h('input', { id: 'join-code', maxlength: 32, placeholder: '输入房间码', autocomplete: 'off' });
  const joinPass = h('input', { id: 'join-pass', type: 'password', maxlength: 32, placeholder: '房间密码（如有）' });
  const humansSel = h('select', { id: 'local-humans' }, [1, 2, 3, 4].map((v) => h('option', { value: v, selected: v === 2 }, `${v} 人`)));
  const botsSel = h('select', { id: 'local-bots' }, Array.from({ length: 8 }, (_, i) => h('option', { value: i, selected: i === 2 }, `${i} 个`)));
  const boardSel = h('select', { id: 'local-board' }, BOARD_IDS.map((id) => h('option', { value: id }, BOARD_NAMES[id] || id)));
  const trophiesSel = h('select', { id: 'local-trophies' }, [2, 3, 4, 5].map((v) => h('option', { value: v, selected: v === 3 }, `${v} 座`)));
  const roomListBox = h('div', { id: 'room-list', class: 'room-list muted' }, '加载中…');
  const ladderBox = h('div', { id: 'ladder-list', class: 'ladder-box muted' }, '加载中…');

  const identityTag = h('span', { class: 'identity-tag', id: 'identity-tag' }, app.me.displayName || app.me.name);
  const identityImport = h('div', { class: 'identity-import hidden', id: 'identity-import' },
    h('input', { id: 'identity-code', placeholder: '粘贴另一台设备的身份码', autocomplete: 'off' }),
    h('button', { class: 'btn small primary', id: 'btn-import-identity', type: 'button', onclick: () => importIdentity() }, '导入身份')
  );
  const updateIdentityTag = () => { identityTag.textContent = app.me.displayName || app.me.name || ''; };
  const copyIdentity = async () => {
    const code = app.identityCode();
    if (!code) { app.toast('身份尚未初始化，请检查网络后重试'); return; }
    try {
      await navigator.clipboard.writeText(code);
      app.toast('身份码已复制；请妥善保管，不要发给他人');
    } catch {
      app.toast('复制失败，请手动保存身份码：' + code);
    }
  };
  const importIdentity = async () => {
    const input = /** @type {HTMLInputElement | null} */ (document.getElementById('identity-code'));
    const code = input ? input.value.trim() : '';
    if (!code) { app.toast('请粘贴身份码'); return; }
    try {
      await app.importIdentity(code);
      nick.value = app.me.name;
      updateIdentityTag();
      if (input) input.value = '';
      identityImport.classList.add('hidden');
      app.toast(`已切换身份：${app.me.displayName || app.me.name}`);
      loadLadder(app, ladderBox);
    } catch (err) { app._apiError(err); }
  };
  const syncNick = () => { const n = app._saveName(nick.value); updateIdentityTag(); return n; };

  const join = async (spectator) => {
    const code = joinCode.value.trim().toUpperCase();
    if (!code) { app.toast('请输入房间码'); return; }
    try {
      syncNick();
      await app.ensureIdentity();
      updateIdentityTag();
      const data = await app.api.joinRoom(code, {
        name: app.me.name, playerId: app.me.playerId, playerSecret: app.me.secret,
        password: joinPass.value.trim(), spectator,
      });
      app._onJoined(data);
    } catch (err) { app._apiError(err); }
  };

  const screen = h('div', { class: 'home' },
    h('header', { class: 'hero' },
      h('h1', {}, '💥 揍击派对 ', h('span', { class: 'accent' }, 'P2P')),
      h('p', { class: 'tagline' }, '欢乐派对桌游 + 迷你小游戏 · 抢道具互相坑队友，主打“友尽” · 支持本地同屏与线上联机 · 最多 8 人')
    ),
    h('div', { class: 'home-grid' },
      h('section', { class: 'card', 'data-tilt': '1' },
        h('h2', {}, '🙋 你的昵称'),
        nick,
        h('div', { class: 'identity-line' },
          h('span', { class: 'muted small' }, '当前身份'),
          identityTag,
          h('button', { class: 'btn small', id: 'btn-copy-identity', type: 'button', onclick: () => copyIdentity() }, '复制身份码'),
          h('button', { class: 'btn small', id: 'btn-switch-device', type: 'button', onclick: () => identityImport.classList.toggle('hidden') }, '切换设备')
        ),
        identityImport,
        h('p', { class: 'muted small' }, '昵称可以重复：系统自动分配 #四位数字 区分，无需自己填写。换设备时复制身份码并在新设备导入，即可保留昵称、段位与积分；身份码相当于密码，请勿泄露。')
      ),
      h('section', { class: 'card', 'data-tilt': '1' },
        h('h2', {}, '🏠 创建房间'),
        h('label', {}, '房间名', roomName),
        h('label', {}, '房间密码', roomPass),
        h('label', {}, '人数上限', roomMax),
        h('button', {
          class: 'btn primary', id: 'btn-create',
          onclick: async () => {
            try {
              syncNick();
              await app.ensureIdentity();
              updateIdentityTag();
              const data = await app.api.createRoom({
                name: app.me.name, playerId: app.me.playerId, playerSecret: app.me.secret, roomName: roomName.value.trim(),
                password: roomPass.value.trim(), maxPeers: Number(roomMax.value),
              });
              app._onJoined(data);
            } catch (err) { app._apiError(err); }
          },
        }, '创建并进入大厅')
      ),
      h('section', { class: 'card', 'data-tilt': '1' },
        h('h2', {}, '🚪 加入房间'),
        h('label', {}, '房间码', joinCode),
        h('label', {}, '密码', joinPass),
        h('div', { class: 'row gap wrap' },
          h('button', {
            class: 'btn primary', id: 'btn-join',
            onclick: () => join(false),
          }, '加入房间'),
          h('button', {
            class: 'btn', id: 'btn-spectate',
            onclick: () => join(true),
          }, '👁 观战加入')
        ),
        h('p', { class: 'muted small' }, '房间满员时仍可以观战身份加入；观战不占玩家座位，有座位时下一局自动转为正式玩家。')
      ),
      h('section', { class: 'card', 'data-tilt': '1' },
        h('h2', {}, '🎮 本地同屏'),
        h('label', {}, '人类玩家', humansSel),
        h('label', {}, '机器人数量', botsSel),
        h('label', {}, '棋盘', boardSel),
        h('label', {}, '获胜奖杯', trophiesSel),
        h('button', {
          class: 'btn primary', id: 'btn-local',
          onclick: () => {
            syncNick();
            const n = Number(humansSel.value);
            const b = Number(botsSel.value);
            if (n + b < 2) { app.toast('至少需要 2 名玩家（人类或机器人）'); return; }
            if (n + b > 8) { app.toast('最多 8 名玩家'); return; }
            const humans = [];
            for (let i = 0; i < n; i += 1) humans.push(i === 0 ? app.me.name : `玩家${i + 1}`);
            app.localCfg = {
              humans,
              bots: b,
              settings: { boardId: boardSel.value, trophiesToWin: Number(trophiesSel.value), minigameEveryRounds: 1 },
            };
            app._launchLocal();
          },
        }, '开始本地游戏'),
        h('p', { class: 'muted small' }, '2 人以上自动开始；多人同屏键位见开局提示。')
      ),
      h('section', { class: 'card', 'data-tilt': '1' },
        h('h2', {}, '🎬 回放'),
        h('p', { class: 'muted small' }, '导入对局中「⬇ 导出」得到的 pummel-p2p.replay JSON 文件，在本地回放器中查看棋盘帧（只在本机解析，不上传）。'),
        h('button', {
          class: 'btn', id: 'btn-import-replay', type: 'button',
          onclick: () => {
            const inp = /** @type {HTMLInputElement | null} */ (document.getElementById('replay-file'));
            if (inp) inp.click();
          },
        }, '📂 导入回放'),
        h('input', {
          type: 'file', id: 'replay-file', accept: 'application/json,.json', class: 'hidden',
          onchange: (e) => {
            const input = /** @type {HTMLInputElement} */ (e.target);
            const f = input.files && input.files[0];
            input.value = '';
            if (f) app._importReplayFile(f);
          },
        })
      )
    ),
    h('section', { class: 'card rooms-card' },
      h('div', { class: 'row between' },
        h('h2', {}, '🌐 公开房间'),
        h('button', { class: 'btn small', onclick: () => loadRooms(app, roomListBox) }, '刷新')
      ),
      roomListBox
    ),
    h('section', { class: 'card ladder-card' },
      h('div', { class: 'row between' },
        h('h2', {}, '🏆 天梯排行榜'),
        h('button', { class: 'btn small', onclick: () => loadLadder(app, ladderBox) }, '刷新')
      ),
      ladderBox,
      h('p', { class: 'muted small ladder-rules' }, describeLadderRules())
    ),
    h('footer', { class: 'home-foot muted small' }, 'Pummel Party like · 零依赖 Node 信令 + 独立 STUN + coturn TURN 支持 · v2.0')
  );
  mountScreen(app, screen);
  staggerIn(screen, '.card', { step: 70, max: 420 });
  const hash = /#room=([A-Za-z0-9_-]+)/.exec(location.hash || '');
  if (hash) joinCode.value = hash[1].toUpperCase();
  loadRooms(app, roomListBox);
  loadLadder(app, ladderBox);
}

export async function loadRooms(app, box) {
  if (!box) return;
  box.replaceChildren(h('div', { class: 'muted' }, '加载中…'));
  try {
    const data = await app.api.listRooms();
    const rooms = data.rooms || [];
    box.replaceChildren();
    if (!rooms.length) {
      box.appendChild(h('div', { class: 'muted' }, '暂时没有公开房间，创建一个吧！'));
      return;
    }
    for (const r of rooms) {
      const canSpectate = r.full && !r.spectatorFull;
      const spectators = Number(r.spectators) || 0;
      box.appendChild(h('div', { class: 'room-row' },
        h('span', { class: 'room-name' }, r.name),
        h('span', { class: 'room-code-chip' }, r.id),
        h('span', { class: 'muted' }, `${r.peers}/${r.maxPeers} 人${spectators ? ` · 👁${spectators}` : ''}`),
        r.hasPassword ? h('span', { class: 'badge warn' }, '🔒 密码') : null,
        r.full ? h('span', { class: 'badge' }, '已满') : null,
        h('button', {
          class: 'btn small' + (r.full ? '' : ' primary'), disabled: r.full && !canSpectate,
          onclick: () => {
            const codeInput = /** @type {HTMLInputElement | null} */ (document.getElementById('join-code'));
            if (codeInput) { codeInput.value = r.id; codeInput.scrollIntoView({ block: 'center' }); codeInput.focus(); }
            if (canSpectate) app.toast(`已填入房间码 ${r.id}，点击「👁 观战加入」即可旁观`);
            else app.toast(`已填入房间码 ${r.id}，输入密码后点击“加入房间”`);
          },
        }, canSpectate ? '👁 观战' : (r.full ? '已满' : '填入'))
      ));
    }
    staggerIn(box, '.room-row', { step: 55, max: 400 });
  } catch (err) {
    box.replaceChildren(h('div', { class: 'muted' }, '无法获取房间列表：' + (err.message || err.code || '网络错误')));
  }
}

export async function loadLadder(app, box) {
  if (!box) return;
  if (app.caps && app.caps.ladderEnabled === false) {
    box.replaceChildren(h('div', { class: 'muted' }, '天梯功能当前未启用'));
    return;
  }
  box.replaceChildren(h('div', { class: 'muted' }, '加载中…'));
  const [boardRes, meRes] = await Promise.allSettled([
    app.api.getLadder(20),
    app.api.getLadderPlayer(app.me.playerId),
  ]);
  const board = boardRes.status === 'fulfilled' ? boardRes.value : null;
  const me = meRes.status === 'fulfilled' && meRes.value ? meRes.value.player : null;
  if (!board && !me) {
    const err = (boardRes.status === 'rejected' && boardRes.reason) || {};
    box.replaceChildren(h('div', { class: 'muted' }, '无法获取天梯数据：' + (err.message || err.code || '网络错误')));
    return;
  }
  const nodes = [];
  if (me) {
    const tier = me.tier || { icon: '🥉', name: '青铜' };
    const bits = [];
    if (me.ranked) {
      bits.push(`第 ${me.rank} 名`, `${me.points} 分`, `${me.wins} 胜 / ${me.games} 局`);
      if (me.streak >= 2) bits.push(`${me.streak} 连胜`);
    } else {
      bits.push('未上榜');
    }
    nodes.push(h('div', { class: 'ladder-me' + (me.ranked ? '' : ' unranked') },
      h('span', { class: 'ladder-me-label' }, `我的天梯 · ${app.me.displayName || app.me.name}`),
      h('span', { class: 'ladder-tier-chip' }, `${tier.icon} ${tier.name}`),
      h('span', { class: 'ladder-me-stats' }, bits.join(' · ')),
      me.ranked && tier.next
        ? h('span', { class: 'muted small' }, `距 ${tier.next.icon} ${tier.next.name} 还差 ${tier.toNext} 分`)
        : (me.ranked ? h('span', { class: 'muted small' }, '已达最高段位') : h('span', { class: 'muted small' }, '线上联机夺冠即可赢取积分'))
    ));
  }
  const players = board && Array.isArray(board.players) ? board.players : [];
  if (!players.length) {
    nodes.push(h('div', { class: 'muted ladder-empty' }, '天梯虚位以待——还没有人赢取积分，快去线上联机拿个冠军吧！'));
  } else {
    const list = h('div', { class: 'ladder-list' });
    for (const p of players) {
      const tier = p.tier || { icon: '🥉', name: '青铜' };
      const isMe = p.playerId === app.me.playerId;
      list.appendChild(h('div', { class: 'ladder-row' + (isMe ? ' me' : '') + (p.rank <= 3 ? ' top' + p.rank : '') },
        h('span', { class: 'ladder-rank' }, ['🥇', '🥈', '🥉'][p.rank - 1] || `#${p.rank}`),
        h('span', { class: 'ladder-name' }, p.name + (isMe ? '（我）' : '')),
        h('span', { class: 'ladder-tier-chip' }, `${tier.icon} ${tier.name}`),
        h('span', { class: 'ladder-points' }, `${p.points} 分`),
        h('span', { class: 'ladder-record muted small' }, `${p.wins} 胜 / ${p.games} 局`)
      ));
    }
    nodes.push(list);
    if (board && board.total > players.length) {
      nodes.push(h('div', { class: 'muted small ladder-more' }, `共 ${board.total} 名玩家上榜 · 已结算 ${board.totalMatches} 场天梯对局（显示前 ${players.length} 名）`));
    }
  }
  box.replaceChildren(...nodes);
  staggerIn(box, '.ladder-row', { step: 30, max: 300 });
}

export async function launchLocal(app) {
  app._teardownSession();
  const cfg = app.localCfg;
  if (cfg && chainPartyDefaultEnabled()) {
    let mod = null;
    try {
      mod = await import('../game/chain-party-session.js');
    } catch (err) {
      app.toast('链对局模块加载失败：' + (err && err.message ? err.message : err));
      return;
    }
    if (app.localCfg !== cfg) return;
    if (mod.shouldUseChainParty()) {
      try {
        const session = new mod.ChainPartySession({
          mode: 'local',
          localCfg: { ...cfg },
          getInput: (scheme) => app.input.inputFor(scheme),
          api: app.api,
        });
        app._attachSession(session);
        app.showParty(session);
      } catch (err) {
        app.toast('本地链对局启动失败：' + (err && err.message ? err.message : err));
        return;
      }
      if (cfg.humans.length > 1) {
        app.toast('本地键位：' + cfg.humans.map((name, i) => `P${i + 1} ${name}：${SCHEME_LABELS[i]}`).join(' ｜ '));
      } else {
        app.toast('操作：' + SCHEME_LABELS[0]);
      }
      return;
    }
  }
  const session = new LocalSession({
    ...app.localCfg,
    getInput: (scheme) => app.input.inputFor(scheme),
  });
  app._attachSession(session);
  app.showParty(session);
  if (app.localCfg.humans.length > 1) {
    app.toast('本地键位：' + app.localCfg.humans.map((name, i) => `P${i + 1} ${name}：${SCHEME_LABELS[i]}`).join(' ｜ '));
  } else {
    app.toast('操作：' + SCHEME_LABELS[0]);
  }
}

export function leaveLocal(app) {
  app._teardownSession();
  app.localCfg = null;
  app.showHome();
}