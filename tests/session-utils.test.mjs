import test from 'node:test';
import assert from 'node:assert/strict';
import { appendReplayFrame, buildReplayExport, REPLAY_MAX_FRAMES } from '../src/shared/replay.js';
import { shouldSendMgInput, MG_INPUT_THROTTLE_MS } from '../src/shared/mg-input.js';

const frame = (lastEventId, phase = 'playing') => ({ lastEventId, phase, players: [{ id: 'a' }] });

test('appendReplayFrame dedupes by lastEventId+phase and fills an empty label', () => {
  const replay = [];
  appendReplayFrame(replay, frame(1), '掷骰');
  appendReplayFrame(replay, frame(1), '重复帧不应新增');
  assert.equal(replay.length, 1);
  assert.equal(replay[0].label, '掷骰');

  const replay2 = [];
  appendReplayFrame(replay2, frame(1), '');
  appendReplayFrame(replay2, frame(1), '补全标签');
  assert.equal(replay2.length, 1);
  assert.equal(replay2[0].label, '补全标签');

  appendReplayFrame(replay2, frame(2));
  assert.equal(replay2.length, 2);
  assert.equal(replay2[1].label, '');
});

test('appendReplayFrame deep-copies frames and caps the buffer', () => {
  const src = frame(10);
  const replay = [];
  appendReplayFrame(replay, src);
  src.players[0].id = 'mutated';
  assert.equal(replay[0].state.players[0].id, 'a', 'frame must be a deep copy');

  for (let i = 0; i < 10; i += 1) appendReplayFrame(replay, frame(100 + i), '', 4);
  assert.equal(replay.length, 4);
  assert.equal(replay[0].state.lastEventId, 106);
  assert.equal(replay[3].state.lastEventId, 109);
  assert.equal(REPLAY_MAX_FRAMES, 600);

  // labels are clipped
  appendReplayFrame(replay, frame(500), 'x'.repeat(200));
  assert.equal(replay[replay.length - 1].label.length, 90);
});

test('buildReplayExport produces a portable, deterministic payload', () => {
  const replay = [];
  appendReplayFrame(replay, frame(1), '开局');
  appendReplayFrame(replay, frame(2), '掷骰');
  const out = buildReplayExport(replay, { exportedAt: '2026-12-17T00:00:00.000Z', mode: 'host', room: 'ABC123' });
  assert.equal(out.format, 'pummel-p2p.replay');
  assert.equal(out.version, 1);
  assert.equal(out.game, 'pummel-p2p');
  assert.equal(out.exportedAt, '2026-12-17T00:00:00.000Z');
  assert.equal(out.mode, 'host');
  assert.equal(out.room, 'ABC123');
  assert.equal(out.frameCount, 2);
  assert.deepEqual(out.frames.map((f) => f.label), ['开局', '掷骰']);
  assert.equal(out.frames[1].state.lastEventId, 2);
  // tolerates junk input
  assert.equal(buildReplayExport(null).frameCount, 0);
  assert.equal(buildReplayExport([]).boardId, null);
});

test('shouldSendMgInput throttles held keys but always lets edge changes through', () => {
  assert.equal(shouldSendMgInput(0, 1000, false), true, 'first packet always passes');
  assert.equal(shouldSendMgInput(1000, 1000 + MG_INPUT_THROTTLE_MS - 1, false), false);
  assert.equal(shouldSendMgInput(1000, 1000 + MG_INPUT_THROTTLE_MS, false), true);
  assert.equal(shouldSendMgInput(1000, 1000 + 1, true), true, 'forced edge change bypasses throttle');
  assert.equal(shouldSendMgInput(1000, 0, false), true);
});