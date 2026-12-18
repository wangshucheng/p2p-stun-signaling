import { h } from './dom.js';
import { pulseOnce } from './motion.js';

/** Placeholder rendered inside the lobby / party header; stays hidden unless `?chain=1`. */
export function chainStatusEl() {
  return h('div', { id: 'chain-status', class: 'chain-status hidden', 'aria-live': 'polite' });
}

/** Refresh the compact chain-miner badge from the live RoomChainSession (if any). */
export function renderChainStatus(app) {
  const el = document.getElementById('chain-status');
  if (!el) return;
  if (!app.chainMode) {
    el.classList.add('hidden');
    return;
  }
  const chain = app.chain;
  if (!chain) {
    if (app.chainLoadError) {
      el.className = 'chain-status error';
      el.textContent = '⛓ 链演示加载失败：' + app.chainLoadError;
      el.title = app.chainLoadError;
    } else {
      el.className = 'chain-status waiting';
      el.textContent = '⛓ 链演示：加载中…';
      el.title = '正在加载浏览器链运行时';
    }
    return;
  }
  const st = chain.stats();
  const nextClass = 'chain-status ' + st.state;
  const stateChanged = app._chainStateKey !== nextClass;
  app._chainStateKey = nextClass;
  el.className = nextClass;
  el.textContent = chain.summary();
  // A miner state flip (waiting → ready → active) gets one glow pulse; plain
  // counter updates stay still so the badge never flickers non-stop.
  if (stateChanged) pulseOnce(el, 'fx-glow', 900);
  let title = `房间 ${st.roomId} · 在线 ${st.peerCount}/${st.requiredPeers} · 仅 dev 演示（密钥可由房间信息推导）`;
  if (st.sessionIdHex) title += ` · session ${st.sessionIdHex.slice(0, 12)}… · genesis ${st.genesisHashHex.slice(0, 12)}…`;
  if (st.localMinerId !== null && st.localMinerId !== undefined) title += ` · 本机矿工 #${st.localMinerId}`;
  if (st.localPlayerId !== null && st.localPlayerId !== undefined) title += ` · 自动对局玩家 #${st.localPlayerId}`;
  if (st.match) {
    title += ` · 区块 ${st.match.blocksApplied}/${st.match.chainLen}`;
    if (st.match.crossPeerInputEnabled) {
      const modes = st.match.crossPeerModes || { joint: 0, empty: 0, safe: 0 };
      title += ` · 跨端输入 联合${modes.joint}/空${modes.empty}/安全${modes.safe}`;
      const tr = st.match.crossPeerTranscript;
      if (tr && tr.digest) title += ` · 联合摘要 ${tr.digest.slice(0, 8)}…`;
      const iw = st.match.inputWindows;
      if (iw) title += ` · 输入窗口 冻结${iw.frozenRecords}/消费${iw.jointConsumed}/结转${iw.leftoverMax}`;
      if (st.inputEnvelopes) {
        title += ` · 输入信封 发${st.inputEnvelopes.sent}/收${st.inputEnvelopes.received}/错${st.inputEnvelopes.invalid}`;
      }
    }
    if (st.playerTx && st.playerTx.broadcasts > 0) {
      title += ` · 玩家TX 发${st.playerTx.networkSends}/ACK收${st.playerTx.acksReceived}/确认${st.match.txConfirmed}/重试${st.match.txRetries}`;
      if (st.playerTx.suppressed > 0) title += `/抑制${st.playerTx.suppressed}`;
    }
    if (st.match.finished) title += ' · 对局已结束';
  }
  el.title = title;
}