// TD-41: every server frame the Rust host can emit (sdks/contract/realtime-frames.json,
// exported by Open Play `export_realtime_frames`) must decode without a protocol failure.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createPluginBinding } from '../dist/plugin.js';
import { RealtimeClient } from '../dist/realtime.js';
import { CrxError, ErrorKind } from '../dist/error.js';

const fixture = JSON.parse(await readFile(new URL('../contract/realtime-frames.json', import.meta.url), 'utf8'));
const env = '00000000-0000-0000-0000-0000000000e1';
const player = '00000000-0000-0000-0000-000000000002';
const hash = 'b'.repeat(64);

class FakeWebSocket {
  static instances = [];
  constructor(url, protocols) { this.url = url; this.protocols = protocols; this.readyState = 0; this.bufferedAmount = 0; this.sent = []; FakeWebSocket.instances.push(this); }
  send(data) { this.sent.push(JSON.parse(data)); }
  open() { this.readyState = 1; this.onopen?.({}); }
  receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  close(code = 1000, reason = '') { this.closeCode = code; this.closeReason = reason; this.readyState = 3; this.onclose?.({ code, reason }); }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
/** Every client a scenario opens; closed after each test even when an assertion fails. */
const opened = [];
async function closeOpened() { for (const realtime of opened.splice(0)) await realtime.close(); }
const int32 = { type: 'integer', format: 'int32', minimum: -2147483648, maximum: 2147483647 };
const binding = createPluginBinding({
  pluginId: 'arena', version: 1, schemaSha256: hash, protocolVersion: 1, codecProfile: 'plugin-v1-decimal-int64',
  schemas: {
    Input: { type: 'object', properties: { x: int32 }, required: ['x'], additionalProperties: false },
    Position: { type: 'object', properties: { x: int32, y: int32 }, required: ['x', 'y'], additionalProperties: false },
    Round: { type: 'object', properties: { round: int32 }, required: ['round'], additionalProperties: false },
    Award: {
      type: 'object',
      properties: {
        awarded: { type: 'integer', format: 'int64', minimum: '0', maximum: '9223372036854775807' },
        nested: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
      },
      required: ['awarded', 'nested'], additionalProperties: false,
    },
  },
  modules: {
    movement: {
      moduleId: 'arena.movement',
      input: { messageType: 'arena.movement.input', schema: 'Input', schemaVersion: 1, delivery: 'strict_input', maxBytes: 4096 },
      state: { messageType: 'arena.movement.state', schema: 'Position', schemaVersion: 1, delivery: 'latest_state', maxBytes: 4096 },
      events: {}, signals: {},
      authorityMode: 'server_authoritative', deliveryClass: 'ephemeral_snapshot', interestPolicy: 'authorized_scene', stateTtlMs: 30000, sequencePolicy: 'strict',
    },
    round: {
      moduleId: 'arena.round',
      events: { settled: { messageType: 'arena.round.settled', schema: 'Round', schemaVersion: 1, delivery: 'best_effort_signal', maxBytes: 4096 } },
      signals: {},
      authorityMode: 'client_cosmetic', deliveryClass: 'ephemeral_signal', interestPolicy: 'authorized_scene', stateTtlMs: 30000, sequencePolicy: 'strict',
    },
  },
  commands: {
    award: {
      name: 'award', kind: 'command', path: '/v1/arena/award', resultPath: '/v1/arena/award/result', method: 'POST',
      requestSchema: 'Input', responseSchema: 'Award', schemaVersion: 1, retry: 'same-key-command', journal: 'reference', access: 'player',
      requestMessageType: 'arena.award.request', responseMessageType: 'arena.award.result', idempotencyRequired: true, receiptRetentionSeconds: 86400,
    },
  },
});

const ID_PLACEHOLDER = '00000000-0000-0000-0000-000000000010';
const SUBSCRIPTION = '00000000-0000-0000-0000-000000000020';
const ROOM_TARGETS = {
  PlayerSelf: {},
  Room: { roomId: '00000000-0000-0000-0000-000000000031' },
  Scene: { sceneId: '00000000-0000-0000-0000-000000000032' },
  InterestSet: { interestSetId: '00000000-0000-0000-0000-000000000033' },
};

/** Connects a fresh client; `readyFrame` replaces the harness Ready when given. */
async function connect(readyFrame) {
  FakeWebSocket.instances.length = 0;
  const current = { environmentId: env, playerId: player, generation: 1n };
  const realtime = new RealtimeClient({
    baseUrl: 'https://api.example.test', environmentId: env,
    fetch: async () => new Response(JSON.stringify({ ticket: 'one-use-ticket' }), { headers: { 'content-type': 'application/json' } }),
    getSession: () => current, webSocket: (url, protocols) => new FakeWebSocket(url, protocols), autoReconnect: false, heartbeatMs: 60_000,
  });
  opened.push(realtime);
  const connecting = realtime.connect();
  await tick();
  const socket = FakeWebSocket.instances.at(-1);
  socket.open();
  socket.receive(readyFrame ?? { type: 'Ready', protocolVersion: 1, connectionId: '00000000-0000-0000-0000-000000000001', playerId: player, sessionEpoch: '7', authorityGeneration: '3' });
  await connecting;
  return { realtime, socket };
}

async function join(realtime, socket, module, target = {}) {
  const joining = realtime.join(module, target);
  const frame = socket.sent.at(-1);
  assert.equal(frame.type, 'Join');
  socket.receive({ type: 'Joined', requestId: frame.requestId, subscriptionId: SUBSCRIPTION, target: { kind: 'PlayerSelf', ...target, ...(Object.keys(target).length ? { kind: Object.keys(ROOM_TARGETS).find((kind) => JSON.stringify(ROOM_TARGETS[kind]) === JSON.stringify(target)) } : {}) } });
  return joining;
}

async function liveMovement(realtime, socket) {
  const subscription = await join(realtime, socket, binding.modules.movement);
  socket.receive({ type: 'Snapshot', subscriptionId: SUBSCRIPTION, resourceId: player, messageType: 'arena.movement.state', schemaVersion: 1, streamEpoch: '1', revision: '1', payload: { x: 0, y: 0 } });
  await Promise.resolve();
  assert.equal(subscription.state, 'live');
  return subscription;
}

/** Runs one fixture frame against a connected client and returns the post-frame client. */
const scenarios = {
  async Ready(frame) {
    const { realtime, socket } = await connect(frame);
    assert.equal(realtime.state.status, 'ready');
    return { realtime, socket };
  },
  async Joined(frame) {
    const { realtime, socket } = await connect();
    const target = ROOM_TARGETS[frame.target.kind];
    const joining = realtime.join(binding.modules.round, target);
    const sent = socket.sent.at(-1);
    socket.receive({ ...frame, requestId: sent.requestId });
    const subscription = await joining;
    assert.equal(subscription.id, frame.subscriptionId);
    return { realtime, socket };
  },
  async Left(frame) {
    const { realtime, socket } = await connect();
    const subscription = await join(realtime, socket, binding.modules.round);
    const leaving = subscription.leave();
    socket.receive({ ...frame, requestId: socket.sent.at(-1).requestId });
    await leaving;
    assert.equal(subscription.state, 'stale');
    return { realtime, socket };
  },
  async CommandResult(frame) {
    const { realtime, socket } = await connect();
    const pending = realtime.command(binding.commands.award, { x: 1 }).send();
    socket.receive({ ...frame, requestId: socket.sent.at(-1).requestId });
    const result = await pending;
    assert.equal(result.awarded, 9223372036854775807n);
    assert.equal(result.nested.ok, true);
    return { realtime, socket };
  },
  async Ack(frame) {
    const { realtime, socket } = await connect();
    const subscription = await liveMovement(realtime, socket);
    const pending = subscription.input.send({ x: 1 });
    const input = socket.sent.at(-1);
    socket.receive({ ...frame, requestId: input.requestId, inputSeq: input.inputSeq });
    const result = await pending;
    assert.equal(result.status, frame.status);
    assert.equal(result.revision, frame.revision === undefined || frame.revision === null ? null : BigInt(frame.revision));
    return { realtime, socket };
  },
  async Snapshot(frame) {
    const { realtime, socket } = await connect();
    const subscription = await join(realtime, socket, binding.modules.movement);
    const seen = [];
    subscription.on(binding.modules.movement.state, (value) => seen.push({ ...value }));
    socket.receive(frame);
    await Promise.resolve();
    assert.equal(subscription.snapshot.revision, 12n);
    assert.deepEqual(seen, [{ x: 10, y: -4 }]);
    return { realtime, socket };
  },
  async DurableRecovery(frame) {
    const { realtime, socket } = await connect();
    const subscription = await join(realtime, socket, binding.modules.round);
    // The fixture snapshot is an opaque serde placeholder; the SDK validates the
    // actor-safe plugin recovery projection (`stream_id` + `records`) separately.
    socket.receive({ ...frame, ...(frame.snapshot === null ? {} : { snapshot: { stream_id: 'arena', records: [] } }) });
    assert.equal(subscription.cursor, frame.cursor);
    assert.equal(subscription.recovery.barrierSequence, BigInt(frame.barrierSequence));
    assert.equal(subscription.recovery.snapshot === null, frame.snapshot === null);
    return { realtime, socket };
  },
  async DurableEvent(frame) {
    const { realtime, socket } = await connect();
    const subscription = await join(realtime, socket, binding.modules.round);
    const seen = [];
    subscription.on(binding.modules.round.events.settled, (value, meta) => seen.push({ value: { ...value }, meta }));
    socket.receive(frame);
    assert.deepEqual(seen.map(({ value }) => value), [{ round: 2 }]);
    assert.equal(seen[0].meta.event.sequence, 6n);
    assert.equal(subscription.cursor, frame.cursor);
    return { realtime, socket };
  },
  async Pong(frame) {
    const { realtime, socket } = await connect();
    socket.receive(frame);
    return { realtime, socket };
  },
  async Error(frame) {
    const { realtime, socket } = await connect();
    const subscription = await liveMovement(realtime, socket);
    let pending;
    let wire = frame;
    if (frame.requestId !== null) {
      pending = subscription.input.send({ x: 1 }).then(() => null, (error) => error);
      wire = { ...frame, requestId: socket.sent.at(-1).requestId };
    }
    socket.receive(wire);
    if (pending) {
      const error = await pending;
      assert.ok(error instanceof CrxError);
    }
    return { realtime, socket };
  },
};

for (const { label, frame } of fixture.frames) {
  test(`realtime frame fixture: ${label} decodes without a protocol failure`, async (t) => {
    t.after(closeOpened);
    assert.equal(typeof scenarios[frame.type], 'function', `uncovered frame type ${frame.type}`);
    const { realtime, socket } = await scenarios[frame.type](frame);
    if (frame.type === 'Error' && frame.code === 'UnsupportedProtocol') {
      // A host-declared protocol mismatch is the one legitimate upgradeRequired path.
      assert.equal(realtime.state.status, 'upgradeRequired');
      assert.equal(socket.closeReason, 'unsupported protocol');
    } else if (frame.type === 'Error' && frame.code === 'AuthenticationFailed') {
      assert.equal(realtime.state.status, 'reauthRequired');
    } else {
      assert.notEqual(realtime.state.status, 'upgradeRequired', `${label}: ${realtime.state.error?.kind}`);
      assert.equal(socket.closeCode, undefined, `${label} closed the socket`);
    }
    await realtime.close();
  });
}

// Pre-CHG-0461 hosts wrote absent optional fields as JSON null (TD-41 root cause);
// the SDK must treat null exactly like an omitted optional field.
for (const { label, frame } of fixture.frames.filter(({ frame }) => frame.type === 'Ack' && frame.revision === undefined)) {
  test(`realtime frame fixture: ${label} with revision null is treated as absent`, async (t) => {
    t.after(closeOpened);
    const { realtime, socket } = await scenarios.Ack({ ...frame, revision: null });
    assert.notEqual(realtime.state.status, 'upgradeRequired');
    assert.equal(socket.closeCode, undefined);
  });
}

test('realtime frame fixture covers every host frame type', () => {
  const types = new Set(fixture.frames.map(({ frame }) => frame.type));
  for (const type of ['Ready', 'Joined', 'Left', 'CommandResult', 'Ack', 'Snapshot', 'DurableRecovery', 'DurableEvent', 'Pong', 'Error']) assert.ok(types.has(type), type);
});

test('Ready authorityGeneration above 2^53 stays exact while an i64 overflow is rejected', async (t) => {
  t.after(closeOpened);
  const ready = fixture.frames.find(({ label }) => label === 'ready').frame;
  assert.equal(ready.authorityGeneration, '9007199254740993');
  const exact = await connect(ready);
  assert.equal(exact.realtime.state.status, 'ready');
  await exact.realtime.close();
  // 2^63 rounds to the same double as i64::MAX; only an exact BigInt path rejects it.
  FakeWebSocket.instances.length = 0;
  const current = { environmentId: env, playerId: player, generation: 1n };
  const realtime = new RealtimeClient({
    baseUrl: 'https://api.example.test', environmentId: env,
    fetch: async () => new Response(JSON.stringify({ ticket: 'one-use-ticket' }), { headers: { 'content-type': 'application/json' } }),
    getSession: () => current, webSocket: (url, protocols) => new FakeWebSocket(url, protocols), autoReconnect: false, heartbeatMs: 60_000,
  });
  opened.push(realtime);
  const connecting = realtime.connect();
  await tick();
  const socket = FakeWebSocket.instances.at(-1);
  socket.open();
  socket.receive({ ...ready, authorityGeneration: '9223372036854775808' });
  await assert.rejects(connecting, (error) => error instanceof CrxError && error.kind === ErrorKind.UpgradeRequired);
  await realtime.close();
});
