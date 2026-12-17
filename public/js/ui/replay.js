import { buildReplayExport, parseReplayImport } from '/shared/replay.js';

/** Minimal read-only session shell so an imported replay can reuse the party stage + loop. */
function createReplaySession(file) {
  /** @type {{update: Function[], toast: Function[], sfx: Function[]}} */
  const listeners = { update: [], toast: [], sfx: [] };
  return {
    mode: 'replay',
    sourceMode: file.mode || null,
    room: file.room || null,
    state: file.frames[0].state,
    mg: null,
    mgResult: null,
    replay: file.frames,
    myPeerId: null,
    on(ev, fn) { if (listeners[ev]) listeners[ev].push(fn); },
    controlledIds() { return new Set(); },
    act() {},
    destroy() { listeners.update = []; listeners.toast = []; listeners.sfx = []; },
  };
}

/** Open an imported replay (already validated by parseReplayImport) in the offline replay viewer. */
export function showReplayViewer(app, file) {
  app._teardownMesh();
  app.lobby = null;
  app._teardownSession();
  const session = createReplaySession(file);
  app._attachSession(session);
  app.showParty(session);
  openReplay(app);
  app._renderAction();
  app.toast(`已导入回放（${file.frames.length} 帧）`);
}

/** Read a user-selected JSON file, validate it and open the replay viewer (or toast the error). */
export async function importReplayFile(app, file) {
  if (!file) return;
  let text = '';
  try { text = await file.text(); } catch { app.toast('读取回放文件失败'); return; }
  const res = parseReplayImport(text);
  if (!res.ok) { app.toast('导入回放失败：' + res.error); return; }
  showReplayViewer(app, res.replay);
}

export function openReplay(app) {
  const s = app.session;
  const els = app.partyEls;
  const frames = s && Array.isArray(s.replay) ? s.replay : [];
  if (!frames.length) { app.toast('暂无可回放的对局'); return; }
  app.replay = { frames: frames.slice(), idx: 0, playing: frames.length > 1, lastTs: 0 };
  if (els) {
    els.winnerOverlay.classList.add('hidden');
    els.resultOverlay.classList.add('hidden');
  }
  syncReplayBar(app);
}

export function syncReplayBar(app) {
  const els = app.partyEls;
  const rp = app.replay;
  if (!els || !els.replayBar) return;
  els.replayBar.classList.toggle('hidden', !rp);
  if (!rp) return;
  const frame = rp.frames[rp.idx] || null;
  const st = frame && frame.state;
  const bits = [`🎬 回放 ${rp.idx + 1}/${rp.frames.length}`];
  if (st) bits.push(`第 ${st.round || 1} 轮`);
  if (frame && frame.label) bits.push(frame.label);
  els.replayInfo.textContent = bits.join(' · ');
  if (els.replayPlay) els.replayPlay.textContent = rp.playing ? '⏸ 暂停' : '▶ 播放';
  if (els.replayPrev) els.replayPrev.disabled = rp.idx <= 0;
  if (els.replayNext) els.replayNext.disabled = rp.idx >= rp.frames.length - 1;
}

export function replayToggle(app) {
  const rp = app.replay;
  if (!rp) return;
  if (!rp.playing && rp.idx >= rp.frames.length - 1) rp.idx = 0;
  rp.playing = !rp.playing;
  rp.lastTs = 0;
  syncReplayBar(app);
}

export function replayStep(app, delta) {
  const rp = app.replay;
  if (!rp) return;
  rp.playing = false;
  rp.idx = Math.max(0, Math.min(rp.frames.length - 1, rp.idx + delta));
  rp.lastTs = 0;
  syncReplayBar(app);
}

export function exitReplay(app) {
  if (!app.replay) return;
  const viewerSession = !!(app.session && app.session.mode === 'replay');
  app.replay = null;
  if (viewerSession) { app.showHome(); return; }
  syncReplayBar(app);
  app._renderAction();
  app._renderOverlays();
}

/** Download the recorded replay (all frames, not just the currently displayed one) as JSON. */
export function exportReplay(app) {
  const s = app.session;
  const frames = s && Array.isArray(s.replay) ? s.replay : [];
  if (!frames.length) { app.toast('暂无可导出的回放'); return; }
  const payload = buildReplayExport(frames, {
    mode: s.mode === 'replay' ? (s.sourceMode || 'local') : (s.mode || null),
    room: (app.lobby && app.lobby.roomId) || s.room || null,
  });
  const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  a.href = url;
  a.download = `pummel-p2p-replay-${payload.room || 'local'}-${stamp}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  app.toast(`回放已导出（${payload.frameCount} 帧）`);
}