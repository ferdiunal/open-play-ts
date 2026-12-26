// 2000 damaged server frames: each one is read or refused with the SDK's typed error. No exception, no hang, no promise left open.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPluginBinding } from '../dist/plugin.js';
import { RealtimeClient } from '../dist/realtime.js';
import { CrxError } from '../dist/error.js';
import { vectors } from './support/match-rig.mjs';

const frames = vectors('realtime-frames.json').frames.map(({ frame }) => frame);
const env = '00000000-0000-0000-0000-0000000000e1';
const player = '00000000-0000-0000-0000-000000000002';
const subscriptionId = '00000000-0000-0000-0000-000000000020';
const int32 = { type: 'integer', format: 'int32', minimum: -2147483648, maximum: 2147483647 };
const object = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const message = (messageType, schema, delivery) => ({ messageType, schema, schemaVersion: 1, delivery, maxBytes: 4096 });
const binding = createPluginBinding({
  pluginId: 'arena', version: 1, schemaSha256: 'b'.repeat(64), protocolVersion: 1, codecProfile: 'plugin-v1-decimal-int64',
  schemas: {
    Input: object({ x: int32 }), Position: object({ x: int32, y: int32 }), Round: object({ round: int32 }),
    Award: object({ awarded: { type: 'integer', format: 'int64', minimum: '0', maximum: '9223372036854775807' }, nested: object({ ok: { type: 'boolean' } }) }),
  },
  modules: {
    movement: {
      moduleId: 'arena.movement', input: message('arena.movement.input', 'Input', 'strict_input'), state: message('arena.movement.state', 'Position', 'latest_state'),
      events: {}, signals: {}, authorityMode: 'server_authoritative', deliveryClass: 'ephemeral_snapshot', interestPolicy: 'authorized_scene', stateTtlMs: 30_000, sequencePolicy: 'strict',
    },
    round: {
      moduleId: 'arena.round', events: { settled: message('arena.round.settled', 'Round', 'best_effort_signal') }, signals: {},
      authorityMode: 'client_cosmetic', deliveryClass: 'ephemeral_signal', interestPolicy: 'authorized_scene', stateTtlMs: 30_000, sequencePolicy: 'strict',
    },
  },
  commands: {
    award: {
      name: 'award', kind: 'command', path: '/v1/arena/award', resultPath: '/v1/arena/award/result', method: 'POST', requestSchema: 'Input', responseSchema: 'Award', schemaVersion: 1,
      retry: 'same-key-command', journal: 'reference', access: 'player', requestMessageType: 'arena.award.request', responseMessageType: 'arena.award.result', idempotencyRequired: true, receiptRetentionSeconds: 86_400,
    },
  },
});

/** Repeatable random numbers in [0, limit). */
function seeded(seed) {
  let state = seed;
  return (limit) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
  };
}

function damage(text, random) {
  let bytes = [...new TextEncoder().encode(text)];
  for (let change = 1 + random(4); change > 0 && bytes.length > 0; change--) {
    const at = random(bytes.length);
    switch (random(5)) {
      case 0: bytes[at] = 32 + random(95); break;
      case 1: bytes.splice(at, 1); break;
      case 2: bytes.splice(at, 0, random(2) === 0 ? 34 : 48 + random(10)); break;
      case 3: bytes.length = Math.max(1, at); break;
      default: bytes = bytes.concat(bytes.slice(at));
    }
  }
  return new TextDecoder().decode(Uint8Array.from(bytes));
}

const ODD_VALUES = [
  null, true, '', 'x', '0', '-1', '01', '9223372036854775807', '9223372036854775808', 0, -1, 1.5, 1e21, [], {}, [null], { kind: 'Scene' }, 'Applied', 'ResyncRequired',
  'UnsupportedProtocol', '00000000-0000-0000-0000-0000000000ff', '__proto__',
];

/** One field of a frame that is otherwise right is wrong, missing or too much. */
function damageField(text, random) {
  const frame = JSON.parse(text);
  const nested = Object.values(frame).filter((value) => value !== null && typeof value === 'object');
  const owner = nested.length > 0 && random(3) === 0 ? nested[random(nested.length)] : frame;
  const keys = Object.keys(owner).filter((key) => owner !== frame || key !== 'type');
  const key = keys[random(keys.length)] ?? 'extra';
  switch (random(8)) {
    case 0: delete owner[key]; break;
    case 1: owner.extra = ODD_VALUES[random(ODD_VALUES.length)]; break;
    default: owner[key] = ODD_VALUES[random(ODD_VALUES.length)];
  }
  return JSON.stringify(frame);
}

const turn = () => new Promise((resolve) => setImmediate(resolve));
const outcome = (promise) => {
  const settled = { done: false, error: null };
  promise.then(() => { settled.done = true; }, (error) => { settled.done = true; settled.error = error; });
  return settled;
};

class Socket {
  readyState = 1;
  bufferedAmount = 0;
  sent = [];
  send(data) { this.sent.push(JSON.parse(data)); }
  close(code = 1000, reason = '') { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code, reason }); }
  /** The text of a frame, as it is on the wire. */
  receive(text) { if (this.readyState === 1) this.onmessage?.({ data: text }); }
}

const ready = JSON.stringify({ type: 'Ready', protocolVersion: 1, connectionId: '00000000-0000-0000-0000-000000000001', playerId: player, sessionEpoch: '7', authorityGeneration: '3' });

/** A client that waits for exactly the frame that comes, so that a frame that is read has something to answer. */
async function clientWaitingFor({ type, target }) {
  const socket = new Socket();
  const realtime = new RealtimeClient({
    baseUrl: 'https://api.example.test', environmentId: env, autoReconnect: false, heartbeatMs: 60_000,
    fetch: async () => new Response('{"ticket":"one-use-ticket"}', { headers: { 'content-type': 'application/json' } }),
    getSession: () => ({ environmentId: env, playerId: player, generation: 1n }), webSocket: () => socket,
  });
  const waiting = [outcome(realtime.connect())];
  while (socket.onopen == null) await turn();
  socket.onopen({});
  if (type === 'Ready') return { realtime, socket, waiting, requestId: null };
  socket.receive(ready);
  await turn();
  const requestId = () => socket.sent.at(-1).requestId;
  if (type === 'Joined') { waiting.push(outcome(realtime.join(binding.modules.round, target))); return { realtime, socket, waiting, requestId: requestId() }; }
  if (type === 'CommandResult') { waiting.push(outcome(realtime.command(binding.commands.award, { x: 1 }).send())); return { realtime, socket, waiting, requestId: requestId() }; }
  const module = ['DurableRecovery', 'DurableEvent'].includes(type) ? binding.modules.round : binding.modules.movement;
  const joining = realtime.join(module, {});
  socket.receive(JSON.stringify({ type: 'Joined', requestId: requestId(), subscriptionId, target: { kind: 'PlayerSelf' } }));
  const subscription = await joining;
  if (type === 'Left') waiting.push(outcome(subscription.leave()));
  if (type === 'Ack' || type === 'Error') {
    socket.receive(JSON.stringify({ type: 'Snapshot', subscriptionId, resourceId: player, messageType: 'arena.movement.state', schemaVersion: 1, streamEpoch: '1', revision: '1', payload: { x: 0, y: 0 } }));
    await turn();
    waiting.push(outcome(subscription.input.send({ x: 1 })));
  }
  return { realtime, socket, waiting, requestId: requestId() };
}

/** The golden frame as the answer to what the client asked. */
const answerTo = (golden, requestId) => ({
  ...golden, ...(golden.requestId == null || requestId === null ? {} : { requestId }), ...(golden.type === 'Ack' ? { inputSeq: '1' } : {}),
  // The snapshot of the file is a placeholder: it is no recovery of a plugin.
  ...(golden.type === 'DurableRecovery' && golden.snapshot !== null ? { snapshot: { stream_id: 'arena', records: [] } } : {}),
});

/** Gives a client 2000 damaged frames, each to a fresh one that waits for it. */
async function survive(damaged) {
  const random = seeded(20_261_225);
  const counts = { read: 0, refused: 0 };
  for (let variant = 0; variant < 2_000; variant++) {
    const golden = frames[random(frames.length)];
    const { realtime, socket, waiting, requestId } = await clientWaitingFor(golden);
    const text = damaged(JSON.stringify(answerTo(golden, requestId)), random);
    const label = `variant ${variant}: ${text}`;
    try {
      assert.doesNotThrow(() => socket.receive(text), label);
      await turn();
      const { error, status } = realtime.state;
      if (error === null) { assert.ok(['authenticating', 'ready', 'live', 'recovering'].includes(status), `${status} after ${label}`); counts.read += 1; }
      else { assert.ok(error instanceof CrxError, label); counts.refused += 1; }
    } finally { await realtime.close(); }
    await turn();
    for (const { done, error } of waiting) {
      assert.ok(done, `a call never ended after ${label}`);
      assert.ok(error === null || error instanceof CrxError, `${error} after ${label}`);
    }
  }
  return counts;
}

test('frames with damaged bytes are read or refused, and never break the client', { timeout: 60_000 }, async (t) => {
  const { read, refused } = await survive(damage);
  t.diagnostic(`${read} read, ${refused} refused`);
  assert.equal(read + refused, 2_000);
  assert.ok(read > 0 && refused > 1_000);
});

test('frames with one wrong field are read or refused, and never break the client', { timeout: 60_000 }, async (t) => {
  const { read, refused } = await survive(damageField);
  t.diagnostic(`${read} read, ${refused} refused`);
  assert.equal(read + refused, 2_000);
  assert.ok(read > 50 && refused > 1_000);
});

test('without damage every golden frame is read', async () => {
  for (const golden of frames) {
    const { realtime, socket, waiting, requestId } = await clientWaitingFor(golden);
    try {
      socket.receive(JSON.stringify(answerTo(golden, requestId)));
      await turn();
      if (golden.type !== 'Error') assert.equal(realtime.state.error, null, JSON.stringify(golden));
      if (!['Error', 'Ready'].includes(golden.type)) assert.deepEqual(waiting.map(({ done, error }) => [done, error]), waiting.map(() => [true, null]), JSON.stringify(golden));
    } finally { await realtime.close(); }
  }
});
