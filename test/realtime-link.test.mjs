// The additions of the realtime client: the pong deadline, the measured line, the order of snapshots, scenes without a state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPluginBinding } from '../dist/plugin.js';
import { RealtimeClient } from '../dist/realtime.js';
import { ErrorKind } from '../dist/error.js';
import { FakeClock, FakeRelayServer, guestScene, hostScene, other, rejection, settle, uuid } from './support/match-rig.mjs';

const env = '00000000-0000-0000-0000-000000000001';
const me = uuid('b1');
const { channel } = createPluginBinding({
  pluginId: 'relay', version: '1.0.0', schemaSha256: 'b'.repeat(64), protocolVersion: 1, codecProfile: 'plugin-v1-decimal-int64',
  schemas: { Body: { type: 'object', properties: { body: { type: 'string', maxLength: 4_000 } }, required: ['body'], additionalProperties: false } },
  modules: {
    channel: {
      moduleId: 'relay.channel', authorityMode: 'server_authoritative', deliveryClass: 'ephemeral_snapshot', interestPolicy: 'authorized_scene', sequencePolicy: 'latest', stateTtlMs: 30_000,
      input: { messageType: 'relay.channel.publish', schema: 'Body', schemaVersion: 1, delivery: 'strict_input', maxBytes: 4_096, ratePerSecond: 40, burst: 80 },
      state: { messageType: 'relay.channel.state', schema: 'Body', schemaVersion: 1, delivery: 'latest_state', maxBytes: 4_096 },
      events: {}, signals: {},
    },
  },
}).modules;

async function connected(options = {}) {
  const clock = new FakeClock();
  const server = new FakeRelayServer(me);
  const session = { value: { environmentId: env, playerId: me, generation: 1n } };
  const events = [];
  const realtime = new RealtimeClient({
    baseUrl: 'https://api.example.test/api', environmentId: env, clock, random: () => 0, reconnectBaseMs: 1_000, diagnostics: (event) => events.push(event),
    fetch: async () => new Response('{"ticket":"one-use-ticket"}', { headers: { 'content-type': 'application/json' } }),
    getSession: () => session.value, webSocket: server.factory, ...options,
  });
  await realtime.connect();
  return { clock, events, realtime, server };
}
const scene = (sceneId) => ({ kind: 'Scene', sceneId });

// ─── The pong deadline ──────────────────────────────────────────────────────

test('a line that says nothing for 10 seconds after a ping is replaced', async () => {
  const { clock, events, realtime, server } = await connected();
  try {
    await realtime.join(channel, scene(hostScene), { awaitSnapshot: false });
    server.answersPings = false;
    await clock.advance(24_999);
    assert.equal(server.sockets.length, 1);
    assert.equal(server.sockets[0].readyState, 1);
    await clock.advance(1);
    assert.equal(server.sockets[0].closed.code, 4_011);
    assert.deepEqual(events.filter(({ kind }) => kind === 'realtime_closed').map(({ reason }) => reason), ['heartbeat_timeout']);
    assert.equal(realtime.state.status, 'backoff');
    await clock.advance(1_000);
    assert.equal(server.sockets.length, 2);
    assert.equal(server.subscription(hostScene) !== undefined, true, 'the scene is joined again');
    assert.equal(realtime.state.error, null);
  } finally { await realtime.close(); }
});

test('any frame proves that the line is alive', async () => {
  const { clock, realtime, server } = await connected();
  try {
    await realtime.join(channel, scene(hostScene), { awaitSnapshot: false });
    server.answersPings = false;
    for (let second = 0; second < 120; second += 8) {
      await clock.advance(8_000);
      server.publish(hostScene, other, { body: String(second) });
    }
    assert.equal(server.sockets.length, 1);
  } finally { await realtime.close(); }
});

test('nothing is left running after the client is closed', async () => {
  const { clock, realtime, server } = await connected();
  server.answersPings = false;
  await clock.advance(16_000);
  await realtime.close();
  assert.equal(clock.pending, 0);
});

// ─── The measured line ──────────────────────────────────────────────────────

test('the line is measured by the answers to inputs and to the client\'s own pings', async () => {
  const { clock, realtime, server } = await connected();
  try {
    const joined = await realtime.join(channel, scene(guestScene), { awaitSnapshot: false });
    assert.deepEqual([realtime.link.samples, realtime.link.quality], [0, 'estimating'], 'joining is no measurement');
    server.answersInputs = false;
    for (let index = 0; index < 5; index++) {
      const sending = joined.input.send({ body: 'x' });
      const frame = server.inputs.at(-1);
      await clock.advance(80);
      server.socket.receive({ type: 'Ack', requestId: frame.requestId, inputSeq: frame.inputSeq, status: 'Applied' });
      await sending;
    }
    assert.deepEqual([realtime.link.samples, realtime.link.rttMs, realtime.link.jitterMs, realtime.link.quality], [5, 80, 0, 'excellent']);
    server.socket.receive({ type: 'Pong', nonce: 'somebody-else' });
    assert.equal(realtime.link.samples, 5, 'only the answer to an own ping counts');
    await clock.advance(15_000);
    assert.equal(realtime.link.samples, 6);
    const { nonce } = JSON.parse(server.socket.sent.at(-1));
    server.socket.receive({ type: 'Pong', nonce });
    assert.equal(realtime.link.samples, 6, 'and only once');
    const { sentMessages, receivedMessages, sentBytes } = realtime.link.total;
    assert.deepEqual([sentMessages, receivedMessages], [8, 10]);
    assert.equal(sentBytes, server.socket.sent.reduce((sum, text) => sum + new TextEncoder().encode(text).byteLength, 0));
    server.socket.close(1006, '');
    await clock.advance(1_000);
    assert.equal(realtime.link.samples, 0, 'another connection is another line');
  } finally { await realtime.close(); }
});

// ─── The order of snapshots ─────────────────────────────────────────────────

test('a snapshot that is older than the last one of its sender is dropped', async () => {
  const { realtime, server } = await connected();
  try {
    const seen = [];
    await realtime.join(channel, scene(hostScene), { awaitSnapshot: false, onState: ({ body }, { snapshot }) => seen.push([body, snapshot.resourceId === other]) });
    const say = (streamEpoch, revision, body, sender = other) => server.publish(hostScene, sender, { body }, { streamEpoch, revision });
    say('5', '7', 'a'); say('5', '6', 'older'); say('5', '7', 'a'); say('4', '99', 'an older epoch'); say('6', '1', 'b'); say('5', '8', 'the epoch before');
    say('6', '9', 'c'); say('6', '10', 'd', me); say('6', '10', 'e');
    // Compared as numbers, not as texts or doubles.
    say('6', '9007199254740993', 'f'); say('6', '9007199254740992', 'older');
    assert.deepEqual(seen, [['a', true], ['b', true], ['c', true], ['d', false], ['e', true], ['f', true]]);
    assert.equal(realtime.state.error, null);
  } finally { await realtime.close(); }
});

// ─── Scenes without a state ─────────────────────────────────────────────────

test('an input can go into a scene that never sends a state only when the join says so', async () => {
  const { clock, realtime, server } = await connected();
  try {
    const joined = await realtime.join(channel, scene(guestScene), { awaitSnapshot: false });
    assert.equal(joined.state, 'live');
    assert.equal(joined.input.trySend({ body: 'x' }), null);
    assert.deepEqual(server.inputs[0].payload, { body: 'x' });
    const waiting = await realtime.join(channel, scene(hostScene));
    assert.equal(waiting.state, 'recovering', 'without the option nothing changed');
    assert.equal(waiting.input.trySend({ body: 'x' }).reason, 'subscription_recovering');
    // After a new connection as well.
    server.socket.close(1006, '');
    assert.equal(joined.input.trySend({ body: 'x' }).kind, ErrorKind.Realtime);
    await clock.advance(1_000);
    assert.equal(joined.state, 'live');
    assert.equal(joined.input.trySend({ body: 'again' }), null);
    assert.deepEqual([server.inputs.length, server.inputs[1].inputSeq], [2, '1']);
  } finally { await realtime.close(); }
});

test('an input that finds no room says so at once and uses up no number', async () => {
  const { realtime, server } = await connected();
  try {
    const joined = await realtime.join(channel, scene(guestScene), { awaitSnapshot: false, maxPendingInputs: 2 });
    server.answersInputs = false;
    const refused = [1, 2, 3].map((body) => joined.input.trySend({ body: String(body) }));
    assert.deepEqual(refused.map((error) => error && [error.kind, error.reason]), [null, null, [ErrorKind.Backpressure, 'input_window_full']]);
    const answer = () => server.inputs.forEach(({ requestId, inputSeq }) => server.socket.receive({ type: 'Ack', requestId, inputSeq, status: 'Applied' }));
    answer();
    assert.equal(joined.input.trySend({ body: '4' }), null);
    assert.deepEqual(server.inputs.map(({ inputSeq }) => inputSeq), ['1', '2', '3']);
    answer();
    assert.equal(joined.input.trySend({ body: 5 }).kind, ErrorKind.Contract, 'the payload is checked');
    assert.equal(joined.input.trySend({ body: '"'.repeat(3_000) }).reason, 'input_too_large');
    for (const maxPendingInputs of [0, 33, 1.5]) assert.equal((await rejection(realtime.join(channel, scene(hostScene), { maxPendingInputs }))).kind, ErrorKind.Configuration);
  } finally { await realtime.close(); }
});

test('a scene that is lost is reported once, and leaving is no loss', async () => {
  const { clock, realtime, server } = await connected();
  try {
    const lost = [];
    const join = (sceneId, name) => realtime.join(channel, scene(sceneId), { awaitSnapshot: false, onLost: (error) => lost.push([name, error.reason]) });
    const left = await join(hostScene, 'left');
    await left.leave();
    await join(guestScene, 'refused');
    server.onJoin = ({ requestId }) => ({ type: 'Error', requestId, code: 'PermissionDenied', retryable: false });
    server.socket.close(1006, '');
    await clock.advance(1_000);
    await settle();
    assert.deepEqual(lost, [['refused', 'permission_denied']]);
    server.onJoin = null;
    await join(guestScene, 'closed');
  } finally { await realtime.close(); }
});

test('a callback that throws does not end the connection', async () => {
  const { realtime, server } = await connected();
  try {
    await realtime.join(channel, scene(hostScene), { awaitSnapshot: false, onState: () => { throw new Error('mine'); } });
    server.publish(hostScene, other, { body: 'x' });
    await settle();
    assert.equal(realtime.state.error, null);
  } finally { await realtime.close(); }
});

test('a frame that cannot be read is reported and ends the connection', async () => {
  for (const text of ['{"type":"Pong"', '{"type":"Unheard"}', '[]']) {
    const { events, realtime, server } = await connected();
    try {
      server.socket.receive(text);
      assert.deepEqual(events.filter(({ kind }) => kind === 'frame_received').at(-1), { kind: 'frame_received', frame: 'invalid', bytes: text.length });
      assert.equal(realtime.state.status, 'upgradeRequired');
    } finally { await realtime.close(); }
  }
});

test('an answer to a join or a leave that is damaged ends the call with the connection', async () => {
  const joining = await connected();
  try {
    joining.server.onJoin = ({ requestId }) => ({ type: 'Joined', requestId, subscriptionId: 'damaged', target: scene(hostScene) });
    assert.equal((await rejection(joining.realtime.join(channel, scene(hostScene)))).kind, ErrorKind.UpgradeRequired);
  } finally { await joining.realtime.close(); }
  const leaving = await connected();
  try {
    const joined = await leaving.realtime.join(channel, scene(hostScene), { awaitSnapshot: false });
    const ending = rejection(joined.leave());
    leaving.server.socket.receive({ type: 'Left', requestId: JSON.parse(leaving.server.socket.sent.at(-1)).requestId, subscriptionId: 'damaged' });
    assert.equal((await ending).kind, ErrorKind.UpgradeRequired);
  } finally { await leaving.realtime.close(); }
});
