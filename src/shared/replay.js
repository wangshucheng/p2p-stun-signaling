import { isValidRestoreState } from './restore.js';

export const REPLAY_MAX_FRAMES = 600;
export const REPLAY_FORMAT = 'pummel-p2p.replay';
export const REPLAY_VERSION = 1;
export const REPLAY_IMPORT_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Append one authoritative state frame to a session replay buffer.
 * Frames with the same `lastEventId + phase` are deduplicated (only filling an empty label),
 * and the buffer is capped at `max` frames (oldest dropped first).
 * Mutates and returns the passed array.
 */
export function appendReplayFrame(replay, state, label = '', max = REPLAY_MAX_FRAMES) {
  if (!Array.isArray(replay) || !state) return replay;
  const last = replay[replay.length - 1];
  const cleanLabel = String(label || '').slice(0, 90);
  if (last && last.state && last.state.lastEventId === state.lastEventId && last.state.phase === state.phase) {
    if (cleanLabel && !last.label) last.label = cleanLabel;
    return replay;
  }
  replay.push({ state: JSON.parse(JSON.stringify(state)), label: cleanLabel });
  while (replay.length > max) replay.shift();
  return replay;
}

/**
 * Build a portable replay export (downloadable JSON). Pure function: the caller supplies
 * `exportedAt` so tests stay deterministic.
 */
export function buildReplayExport(frames, { exportedAt = new Date().toISOString(), room = null, mode = null, version = REPLAY_VERSION } = {}) {
  const list = Array.isArray(frames) ? frames : [];
  const first = list[0] && list[0].state;
  return {
    format: REPLAY_FORMAT,
    version,
    game: 'pummel-p2p',
    exportedAt,
    mode: mode || null,
    room: room || null,
    boardId: first && first.board ? first.board.id : null,
    frameCount: list.length,
    frames: list.map((f) => ({ label: String(f && f.label ? f.label : '').slice(0, 90), state: f ? f.state : null })),
  };
}

/**
 * Parse + validate an imported `pummel-p2p.replay` JSON document (exported by buildReplayExport).
 * Every frame's state must pass the same structural + semantic validator used for host restores,
 * so a hand-crafted file cannot render impossible boards or arbitrary objects. Pure function:
 * never throws, returns `{ok:true, replay}` or `{ok:false, error}`.
 */
export function parseReplayImport(input, { maxFrames = REPLAY_MAX_FRAMES, maxBytes = REPLAY_IMPORT_MAX_BYTES } = {}) {
  let obj = input;
  if (typeof input === 'string') {
    const bytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(input).length : input.length;
    if (bytes > maxBytes) return { ok: false, error: '回放文件过大' };
    if (!input.trim()) return { ok: false, error: '文件内容为空' };
    try { obj = JSON.parse(input); } catch { return { ok: false, error: '不是有效的 JSON 文件' }; }
  } else if (input && typeof input === 'object') {
    try {
      const s = JSON.stringify(input);
      if (typeof s !== 'string' || s.length > maxBytes * 2) return { ok: false, error: '回放文件过大' };
    } catch { return { ok: false, error: '无效的回放数据' }; }
  } else {
    return { ok: false, error: '无效的回放数据' };
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, error: '回放格式不正确' };
  if (obj.format !== REPLAY_FORMAT) return { ok: false, error: '不是 pummel-p2p 回放文件' };
  if (obj.version !== REPLAY_VERSION) return { ok: false, error: `不支持的回放版本（${String(obj.version)}）` };
  if (!Array.isArray(obj.frames) || !obj.frames.length) return { ok: false, error: '回放中没有帧' };
  if (obj.frames.length > maxFrames) return { ok: false, error: `回放帧数过多（${obj.frames.length} > ${maxFrames}）` };
  const frames = [];
  for (let i = 0; i < obj.frames.length; i += 1) {
    const f = obj.frames[i];
    if (!f || typeof f !== 'object' || Array.isArray(f) || !isValidRestoreState(f.state)) {
      return { ok: false, error: `第 ${i + 1} 帧状态无效` };
    }
    frames.push({ label: String(f.label === undefined || f.label === null ? '' : f.label).slice(0, 90), state: f.state });
  }
  return {
    ok: true,
    replay: {
      format: REPLAY_FORMAT,
      version: REPLAY_VERSION,
      exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : null,
      mode: typeof obj.mode === 'string' ? obj.mode : null,
      room: typeof obj.room === 'string' ? obj.room : null,
      boardId: frames[0].state.board ? frames[0].state.board.id : null,
      frameCount: frames.length,
      frames,
    },
  };
}