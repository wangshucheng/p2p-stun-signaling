import { h } from './dom.js';
import { pulseOnce, boostFx, fxBoostConfig } from './motion.js';

/**
 * Floating "临时提档" chip, shown only where the FX budget is the implicit
 * chain-page `low` (no explicit `?fx=`, no reduced motion). One click lends the
 * page `full` effects for a few seconds (`?fxboost=<ms>` overrides the default
 * 8s) and then falls back to `low` on its own; the frame guard keeps sampling
 * during the boost and ends it early if frames slow down. Returns the button
 * or null when the page does not qualify.
 */
export function installFxBoost() {
  if (typeof document === 'undefined' || !document.body) return null;
  const existing = document.getElementById('fx-boost');
  if (existing) return existing;
  const cfg = fxBoostConfig();
  if (!cfg.allowed) return null;
  const secs = Math.max(1, Math.round(cfg.ms / 1000));
  let active = false;
  const paint = (remaining) => {
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.textContent = active ? `✨ 动效 ${Math.max(1, Math.ceil(remaining / 1000))}s` : '✨ 动效';
  };
  const btn = h('button', {
    id: 'fx-boost', type: 'button', class: 'fx-boost', 'aria-pressed': 'false',
    title: `链演示页默认冻结环境动画（low）。点击临时提档到完整动效 ${secs} 秒，到点自动回落；提档期间若帧间隔变慢会立即提前回落，再次点击可重新计时。`,
    onclick: () => {
      active = true;
      const r = boostFx({
        ms: cfg.ms,
        onTick: (remaining) => { if (active) paint(remaining); },
        onChange: (level) => { active = level === 'full'; paint(0); },
      });
      if (!r) { active = false; paint(0); return; }
      paint(r.duration);
    },
  });
  paint(0);
  document.body.appendChild(btn);
  return btn;
}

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
    const panel = document.getElementById('evm-settlement');
    if (panel) panel.classList.add('hidden');
    return;
  }
  // Signing panel is opt-in (`?chain=1&duel=1&evmSign=1` or window.__P2P_EVM_SIGN__):
  // it signs with dev-only room-derived keys, so never expose it by default.
  if (!app.evmSignMode) {
    const panel = document.getElementById('evm-settlement');
    if (panel) panel.classList.add('hidden');
  }
  // The signing panel lives on <body> (lobby and party screens both drive the chain demo).
  ensureChainSettlementEl(app);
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

  // EVM settlement-signing panel: appears once the duel has a finished settlement payload
  // (and only when explicitly enabled via ?evmSign=1 / __P2P_EVM_SIGN__).
  if (app.evmSignMode) {
    ensureChainSettlementEl(app);
    const panel = document.getElementById('evm-settlement');
    if (panel) {
      const ready = !!(st.match && st.match.finished
        && typeof chain.settlementPayload === 'function' && chain.settlementPayload());
      panel.classList.toggle('hidden', !ready);
      if (ready && typeof app._paintEvmPanel === 'function') app._paintEvmPanel();
    }
  }
}

/* ----------------------------- EVM settlement signing panel ----------------------------- */

const EVM_FORM_KEY = 'pummel.evmSettlement.v1';
const EVM_FORM_DEFAULTS = Object.freeze({
  chainId: '84532', // Base Sepolia
  contract: '',
  rewardScale: '1', // 1: 1 off-chain point == 1 on-chain point (points-escrow mode)
});

function loadEvmForm(app) {
  if (app._evmForm) return app._evmForm;
  const form = { ...EVM_FORM_DEFAULTS };
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(EVM_FORM_KEY) || 'null'); } catch { saved = null; }
  if (saved && typeof saved === 'object') {
    if (typeof saved.chainId === 'string' && /^\d+$/.test(saved.chainId)) form.chainId = saved.chainId;
    if (typeof saved.contract === 'string' && /^0x[0-9a-fA-F]{40}$/.test(saved.contract.trim())) form.contract = saved.contract.trim();
    if (typeof saved.rewardScale === 'string' && /^\d+$/.test(saved.rewardScale)) form.rewardScale = saved.rewardScale;
  }
  app._evmForm = form;
  return form;
}

function saveEvmForm(form) {
  try { localStorage.setItem(EVM_FORM_KEY, JSON.stringify(form)); } catch { /* private mode / quota */ }
}

function shortAddr(value) {
  const s = String(value || '');
  return s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : (s || '—');
}

/** Mount the signing panel on <body> once (hidden until the duel finishes). Only when ?evmSign=1. */
export function ensureChainSettlementEl(app) {
  if (typeof document === 'undefined' || !document.body || !app) return null;
  if (!app.evmSignMode) {
    const existing = document.getElementById('evm-settlement');
    if (existing) existing.classList.add('hidden');
    return null;
  }
  let panel = document.getElementById('evm-settlement');
  if (!panel) {
    panel = chainSettlementEl(app);
    document.body.appendChild(panel);
  }
  return panel;
}

/**
 * Fixed bottom-right panel mounted on <body>. Hidden until the chain demo
 * finishes a duel; then the local miner can build the settlement digest, sign
 * it with its dev-only settlement key and copy the JSON bundle. Pure crypto
 * lives in `/chain/evm-browser-settlement.js` (allowlisted).
 */
export function chainSettlementEl(app) {
  const form = loadEvmForm(app);
  const state = app._evmSettlement || (app._evmSettlement = { bundle: null, sigs: {}, error: '', mod: null, _key: '' });
  state._key = ''; // fresh DOM: force a full repaint even when state came from an earlier mount
  const chainInput = h('input', {
    id: 'evm-chain-id', class: 'evm-input', type: 'text', value: form.chainId,
    inputmode: 'numeric', autocomplete: 'off', spellcheck: 'false',
  });
  const contractInput = h('input', {
    id: 'evm-contract', class: 'evm-input', type: 'text', value: form.contract,
    placeholder: '0x… 已部署的 PummelSettlement 地址', autocomplete: 'off', spellcheck: 'false',
  });
  const scaleInput = h('input', {
    id: 'evm-reward-scale', class: 'evm-input', type: 'text', value: form.rewardScale,
    inputmode: 'numeric', autocomplete: 'off', spellcheck: 'false',
  });
  const minerEl = h('span', { id: 'evm-miner', class: 'evm-miner' }, '—');
  const metaEl = h('div', { id: 'evm-meta', class: 'evm-meta' }, '对局结束后点击「① 生成摘要」。');
  const minersEl = h('div', { id: 'evm-miners', class: 'evm-miners' });
  const outEl = h('textarea', {
    id: 'evm-out', class: 'evm-out', readonly: '', rows: 8, spellcheck: 'false',
    placeholder: '生成的结算 JSON（digest / descriptor / settlement / sigs）会出现在这里',
  });
  const extractBtn = h('button', { id: 'evm-generate', class: 'btn small primary', type: 'button' }, '① 生成摘要');
  const signBtn = h('button', { id: 'evm-sign', class: 'btn small', type: 'button', disabled: true }, '② 本机矿工签名');
  const copyBtn = h('button', { id: 'evm-copy', class: 'btn small', type: 'button', disabled: true }, '③ 复制 JSON');

  const readLocalMinerId = () => {
    try {
      const st = app && app.chain ? app.chain.stats() : null;
      const id = st ? st.localMinerId : null;
      return Number.isInteger(id) && id >= 0 && id < 4 ? id : null;
    } catch { return null; }
  };

  const paintMiner = () => {
    const id = readLocalMinerId();
    let addr = null;
    try {
      if (id !== null && app.chain.descriptor && typeof app.chain.descriptor.settleAddressForMiner === 'function') {
        addr = app.chain.descriptor.settleAddressForMiner(id);
      }
    } catch { addr = null; }
    minerEl.textContent = id === null ? '非矿工席位 · 仅可查看' : `本机矿工 #${id} · ${shortAddr(addr)}`;
  };

  const paint = () => {
    const localMinerId = readLocalMinerId();
    const sigCount = Object.keys(state.sigs).length;
    const key = [state.bundle ? state.bundle.digest : '', sigCount, localMinerId, state.error].join('|');
    if (key === state._key) return;
    state._key = key;
    if (!state.bundle) {
      metaEl.classList.toggle('error', !!state.error);
      metaEl.textContent = state.error ? `生成失败：${state.error}` : '对局结束后点击「① 生成摘要」。';
      minersEl.replaceChildren();
      outEl.value = '';
      signBtn.disabled = true;
      copyBtn.disabled = true;
      return;
    }
    const b = state.bundle;
    const s = b.settlement;
    metaEl.classList.remove('error');
    const winnerText = s.winner === 2 ? '—' : `#${s.winner}`;
    metaEl.textContent = `digest ${b.digest.slice(0, 18)}… · lastEpoch ${s.lastEpoch} · result ${s.result} · winner ${winnerText} · 已签 ${sigCount}/4 · ${shortAddr(b.contract)}`;
    minersEl.replaceChildren(...(b.descriptorJson.miners || []).map((m) => {
      const addr = String(m.settleAddress || '').toLowerCase();
      const signed = addr && state.sigs[addr] ? '✓ ' : '';
      const cls = 'evm-miner-chip' + (m.id === localMinerId ? ' local' : '') + (addr && state.sigs[addr] ? ' signed' : '');
      return h('span', { class: cls, title: addr || '' }, `#${m.id} ${signed}${shortAddr(addr)}`);
    }));
    try {
      outEl.value = state.mod ? state.mod.settlementExportJson(b, state.sigs) : '';
    } catch (err) {
      outEl.value = '导出失败：' + (err && err.message ? err.message : String(err));
    }
    signBtn.disabled = localMinerId === null;
    copyBtn.disabled = false;
  };

  extractBtn.onclick = async () => {
    try {
      if (!app.chain) throw new Error('链会话未就绪');
      const st = app.chain.stats();
      const payload = typeof app.chain.settlementPayload === 'function' ? app.chain.settlementPayload() : null;
      if (!payload || !st.match || !st.match.finished) throw new Error('对局尚未结束，结算 payload 未生成');
      const stateRoot = st.runtime && st.runtime.node ? st.runtime.node.stateRoot : '';
      const chainId = chainInput.value.trim();
      const contract = contractInput.value.trim();
      const rewardScale = scaleInput.value.trim();
      if (!/^\d+$/.test(chainId) || BigInt(chainId) <= 0n) throw new Error('chainId 需为正整数（Base Sepolia = 84532）');
      if (!/^0x[0-9a-fA-F]{40}$/.test(contract)) throw new Error('请填写已部署的 PummelSettlement 合约地址（0x + 40 位十六进制）');
      if (!/^\d+$/.test(rewardScale) || BigInt(rewardScale) <= 0n) throw new Error('rewardScale 需为正整数');
      // @ts-ignore -- `/chain/*` comes from the browser-safe src/chain allowlist at runtime (outside jsconfig's TS graph).
      const mod = await import('/chain/evm-browser-settlement.js');
      const bundle = mod.buildBrowserSettlementBundle({
        descriptor: app.chain.descriptor, payload, stateRoot, chainId, contract, rewardScale,
      });
      state.bundle = bundle;
      state.sigs = {};
      state.error = '';
      state.mod = mod;
      state._key = '';
      app._evmForm = { chainId, contract, rewardScale };
      saveEvmForm(app._evmForm);
      paintMiner();
      paint();
      if (typeof app.toast === 'function') app.toast('EVM 结算摘要已生成');
    } catch (err) {
      state.bundle = null;
      state.sigs = {};
      state.error = err && err.message ? err.message : String(err);
      state._key = '';
      paintMiner();
      paint();
      if (typeof app.toast === 'function') app.toast('EVM 结算：' + state.error);
    }
  };

  signBtn.onclick = async () => {
    try {
      if (!state.bundle) throw new Error('请先生成摘要');
      const id = readLocalMinerId();
      if (id === null) throw new Error('本机不是矿工席位，无法签名');
      const key = app.chain.descriptor.settleKeyForMiner(id);
      // @ts-ignore -- `/chain/*` comes from the browser-safe src/chain allowlist at runtime (outside jsconfig's TS graph).
      const mod = state.mod || await import('/chain/evm-browser-settlement.js');
      state.mod = mod;
      const res = mod.signBrowserSettlement({ digest: state.bundle.digest, privateKey: key.privateKeyHex });
      state.sigs[res.signer] = res.signature;
      state._key = '';
      paint();
      if (typeof app.toast === 'function') app.toast(`已用矿工 #${id} 结算钥签名（${shortAddr(res.signer)}）`);
    } catch (err) {
      if (typeof app.toast === 'function') app.toast('EVM 签名失败：' + (err && err.message ? err.message : String(err)));
    }
  };

  copyBtn.onclick = async () => {
    if (!state.bundle) return;
    try {
      await navigator.clipboard.writeText(outEl.value);
      if (typeof app.toast === 'function') app.toast('结算 JSON 已复制到剪贴板');
    } catch {
      try { outEl.focus(); outEl.select(); } catch { /* ignore */ }
      if (typeof app.toast === 'function') app.toast('剪贴板不可用：请手动复制文本框内容');
    }
  };

  app._paintEvmPanel = () => { paintMiner(); paint(); };
  paintMiner();
  paint();

  return h('section', { id: 'evm-settlement', class: 'evm-settlement hidden', 'aria-label': 'EVM 结算签名' },
    h('div', { class: 'evm-head' },
      h('strong', {}, '⛓ EVM 结算签名（dev-only）'),
      minerEl
    ),
    h('div', { class: 'evm-note' }, '演示用途：签名钥由公开房间信息确定性推导，任何人可重算，切勿用于真实资金。'),
    h('div', { class: 'evm-grid' },
      h('label', { class: 'evm-field' }, h('span', {}, 'chainId'), chainInput),
      h('label', { class: 'evm-field' }, h('span', {}, 'rewardScale（积分倍率）'), scaleInput),
      h('label', { class: 'evm-field evm-field-wide' }, h('span', {}, '合约地址'), contractInput)
    ),
    metaEl,
    minersEl,
    h('div', { class: 'evm-actions' }, extractBtn, signBtn, copyBtn),
    outEl,
    h('p', { class: 'evm-note' }, 'dev-only：结算钥由 roomId 确定性派生，同房间任何人可重算；仅供本地 / 测试网演示，切勿用于真实资产。')
  );
}