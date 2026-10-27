// SPEC-0374 (Open Play SPEC-0181 K9, K10): AFK kapanışı `idleClosed` durumu + geri çağrı olarak açığa çıkar; ilişkisiz `ResyncRequired`
// hatası tüm aboneliklerin tam resync'ine yayılmaz.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlayerClient } from '../dist/player.js';
import { createPluginBinding } from '../dist/plugin.js';
import {
  REALTIME_IDLE_CLOSE_CODE, REALTIME_IDLE_CLOSE_REASON, RealtimeClient, isIdleClose,
} from '../dist/realtime.js';
import { CrxError, ErrorKind } from '../dist/error.js';

const env = '00000000-0000-0000-0000-000000000001';
const player = '00000000-0000-0000-0000-000000000002';
const connection = '00000000-0000-0000-0000-000000000004';
const connection2 = '00000000-0000-0000-0000-000000000009';
const sceneA = '00000000-0000-0000-0000-000000000005';
const sceneB = '00000000-0000-0000-0000-000000000015';
const subscriptionA = '00000000-0000-0000-0000-000000000006';
const subscriptionB = '00000000-0000-0000-0000-000000000016';
const subscriptionA2 = '00000000-0000-0000-0000-000000000007';
const cursor = '00000000-0000-0000-0000-00000000000a';
const unrelatedRequest = '00000000-0000-0000-0000-0000000000ff';
const hash = 'a'.repeat(64);

function artifact() {
  return {
    pluginId: 'arena', version: 1, schemaSha256: hash, protocolVersion: 1,
    codecProfile: 'plugin-v1-decimal-int64',
    schemas: {
      Input: { type: 'object', properties: { x: { type: 'integer', format: 'uint32', minimum: 0, maximum: 4294967295 } }, required: ['x'], additionalProperties: false },
      State: { type: 'object', properties: { value: { type: 'integer', format: 'int64', minimum: '0', maximum: '9223372036854775807' } }, required: ['value'], additionalProperties: false },
    },
    modules: {
      drive: {
        moduleId: 'arena.drive',
        input: { messageType: 'arena.drive.input', schema: 'Input', schemaVersion: 1, delivery: 'strict_input', maxBytes: 4096 },
        state: { messageType: 'arena.drive.state', schema: 'State', schemaVersion: 1, delivery: 'latest_state', maxBytes: 65536 },
        events: {},
        signals: {},
        authorityMode: 'server_authoritative',
        deliveryClass: 'ephemeral_snapshot',
        interestPolicy: 'authorized_scene',
        stateTtlMs: 30000,
        sequencePolicy: 'strict',
      },
    },
  };
}

class FakeWebSocket {
  static instances = [];
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }
  send(data) { this.sent.push(JSON.parse(data)); }
  open() { this.readyState = 1; this.onopen?.({}); }
  receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  close(code = 1000, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

class FakeClock {
  constructor() { this.time = 0; this.timers = []; this.order = 0; }
  now = () => this.time;
  setTimeout = (callback, milliseconds) => {
    const timer = { at: this.time + milliseconds, callback, cancelled: false, order: this.order++ };
    this.timers.push(timer);
    return timer;
  };
  clearTimeout = (timer) => { if (timer) timer.cancelled = true; };
  advance(milliseconds) {
    this.time += milliseconds;
    while (true) {
      const due = this.timers.filter((timer) => !timer.cancelled && timer.at <= this.time)
        .sort((left, right) => left.at - right.at || left.order - right.order)[0];
      if (!due) return;
      due.cancelled = true;
      this.timers = this.timers.filter((timer) => timer !== due);
      due.callback();
    }
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function jsonResponse(value) {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
}

function setup(extra = {}) {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const tickets = { count: 0 };
  const fetch = async () => { tickets.count++; return jsonResponse({ ticket: 'one-use-ticket' }); };
  const realtime = new RealtimeClient({
    baseUrl: 'https://api.example.test', environmentId: env, fetch,
    getSession: () => current.value,
    webSocket: (url, protocols) => new FakeWebSocket(url, protocols),
    heartbeatMs: 60_000, clock, random: () => 0, maxReconnectAttempts: 3,
    ...extra,
  });
  return { realtime, clock, tickets, binding: createPluginBinding(artifact()) };
}

async function openRealtime(realtime, ready = {}) {
  const connecting = realtime.connect();
  await tick();
  const socket = FakeWebSocket.instances.at(-1);
  assert.ok(socket);
  socket.open();
  assert.deepEqual(socket.sent[0], { type: 'Authenticate', protocolVersion: 1, ticket: 'one-use-ticket' });
  socket.receive({ type: 'Ready', protocolVersion: 1, connectionId: ready.connectionId ?? connection, playerId: player, sessionEpoch: ready.sessionEpoch ?? '7', authorityGeneration: '3' });
  await connecting;
  return socket;
}

async function joinScene(realtime, binding, socket, sceneId, subscriptionId) {
  const joining = realtime.join(binding.modules.drive, { sceneId });
  const frame = socket.sent.at(-1);
  assert.equal(frame.type, 'Join');
  socket.receive({ type: 'Joined', requestId: frame.requestId, subscriptionId, target: { kind: 'Scene', sceneId } });
  const joined = await joining;
  return { joined, frame };
}

function snapshot(socket, subscriptionId) {
  socket.receive({ type: 'Snapshot', subscriptionId, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '1', payload: { value: '1' } });
}

const joinFrames = (socket) => socket.sent.filter((frame) => frame.type === 'Join');

// ── K9: AFK kapanışı ─────────────────────────────────────────────────────────────────────────

test('S7: the idle close constants and the isIdleClose guard pin code and reason together', () => {
  assert.equal(REALTIME_IDLE_CLOSE_CODE, 4100);
  assert.equal(REALTIME_IDLE_CLOSE_REASON, 'idle_timeout');
  assert.equal(isIdleClose({ code: 4100, reason: 'idle_timeout', wasClean: true, local: false }), true);
  assert.equal(isIdleClose({ code: 4100, reason: 'other', wasClean: true, local: false }), false);
  assert.equal(isIdleClose({ code: 4101, reason: 'idle_timeout', wasClean: true, local: false }), false);
  assert.equal(isIdleClose({ code: 4100, reason: 'idle_timeout', wasClean: true, local: true }), false, 'yerel kapanış sunucu kapanışı değildir');
  assert.equal(isIdleClose(null), false);
});

test('S1: a 4100/idle_timeout close parks the client in idleClosed: no reconnect, onIdleClose once, subscriptions keep recovering', async () => {
  const idle = [];
  const { realtime, clock, tickets, binding } = setup({ onIdleClose: (info) => idle.push(info) });
  const socket = await openRealtime(realtime);
  const { joined } = await joinScene(realtime, binding, socket, sceneA, subscriptionA);
  snapshot(socket, subscriptionA);
  await tick();
  assert.equal(joined.state, 'live');

  socket.close(4100, 'idle_timeout');
  assert.equal(realtime.state.status, 'idleClosed');
  assert.equal(realtime.state.error, null, 'AFK kapanışı bir hata değildir');
  assert.deepEqual(realtime.lastClose, { code: 4100, reason: 'idle_timeout', wasClean: null, local: false });
  assert.equal(idle.length, 1);
  assert.deepEqual(idle[0], realtime.lastClose);
  assert.equal(joined.state, 'recovering', 'abonelikler cursor ile kurtarılmak üzere bekler');

  clock.advance(10 * 60_000);
  await tick();
  await tick();
  assert.equal(FakeWebSocket.instances.length, 1, 'otomatik yeniden bağlanma YOK');
  assert.equal(tickets.count, 1, 'yeni bilet istenmedi');
  assert.equal(realtime.state.status, 'idleClosed', 'terminal: zamanla değişmez');
  await realtime.close();
});

test('S1b: idleClosed ignores autoReconnect settings and refuses new joins until connect() is called', async () => {
  const { realtime, clock, binding } = setup({ autoReconnect: true, onIdleClose: () => {} });
  const socket = await openRealtime(realtime);
  socket.close(4100, 'idle_timeout');
  clock.advance(60_000);
  await tick();
  assert.equal(realtime.state.status, 'idleClosed', 'autoReconnect açık olsa da AFK kapanışı terminaldir');
  await assert.rejects(
    realtime.join(binding.modules.drive, { sceneId: sceneA }),
    (error) => error instanceof CrxError && error.kind === ErrorKind.Realtime,
  );
  await realtime.close();
});

test('S2: connect() from idleClosed resumes the subscriptions with their cursor on a fresh socket', async () => {
  const idle = [];
  const { realtime, tickets, binding } = setup({ onIdleClose: (info) => idle.push(info) });
  const socket = await openRealtime(realtime);
  const { joined } = await joinScene(realtime, binding, socket, sceneA, subscriptionA);
  socket.receive({ type: 'DurableRecovery', subscriptionId: subscriptionA, cursor, barrierSequence: '1', coveredEventIds: [] });
  assert.equal(joined.cursor, cursor);
  socket.close(4100, 'idle_timeout');
  assert.equal(realtime.state.status, 'idleClosed');

  const next = await openRealtime(realtime, { connectionId: connection2, sessionEpoch: '8' });
  assert.equal(tickets.count, 2, 'Devam et yeni bilet ister');
  await tick();
  await tick();
  const resume = next.sent.at(-1);
  assert.equal(resume.type, 'Join');
  assert.equal(resume.cursor, cursor, 'kurtarma actor-bound cursor ile');
  next.receive({ type: 'Joined', requestId: resume.requestId, subscriptionId: subscriptionA2, target: { kind: 'Scene', sceneId: sceneA } });
  await tick();
  next.receive({ type: 'DurableRecovery', subscriptionId: subscriptionA2, cursor, barrierSequence: '1', coveredEventIds: [] });
  await tick();
  assert.equal(joined.state, 'live');
  assert.equal(realtime.state.status, 'live');
  assert.equal(idle.length, 1, 'ikinci bağlantıda geri çağrı tekrar çağrılmaz');
  await realtime.close();
});

test('S9 (review F3): without an onIdleClose handler a 4100/idle_timeout close is an ordinary drop (0.1.11 behaviour), the parked state is opt-in', async () => {
  for (const autoReconnect of [true, undefined]) {
    const { realtime, clock, tickets, binding } = setup(autoReconnect === undefined ? {} : { autoReconnect });
    const socket = await openRealtime(realtime);
    const { joined } = await joinScene(realtime, binding, socket, sceneA, subscriptionA);
    socket.close(4100, 'idle_timeout');
    assert.notEqual(realtime.state.status, 'idleClosed', 'a consumer that never said it handles the park is not stranded');
    assert.equal(realtime.state.status, 'backoff', 'the same path as every other close (S3)');
    assert.equal(joined.state, 'recovering');
    assert.deepEqual(realtime.lastClose, { code: 4100, reason: 'idle_timeout', wasClean: null, local: false }, 'the close summary is still recorded');
    assert.equal(isIdleClose(realtime.lastClose), true, 'a polling consumer can still read it');
    clock.advance(1000);
    await tick();
    await tick();
    assert.equal(tickets.count, 2, 'the SDK reconnects on its own with a fresh ticket');
    await realtime.close();
  }
});

test('S3: every other close still reconnects (only code 4100 with reason idle_timeout parks the client)', async () => {
  for (const [code, reason] of [[1006, 'network lost'], [1001, 'going away'], [4011, 'socket error'], [4100, 'other_reason'], [4101, 'idle_timeout'], [1000, 'idle_timeout']]) {
    const idle = [];
    const { realtime, clock, tickets } = setup({ onIdleClose: (info) => idle.push(info) });
    const socket = await openRealtime(realtime);
    socket.close(code, reason);
    assert.equal(realtime.state.status, 'backoff', `${code}/${reason}`);
    assert.equal(idle.length, 0, `${code}/${reason}`);
    clock.advance(1000);
    await tick();
    await tick();
    assert.equal(tickets.count, 2, `${code}/${reason}: yeniden bağlanma yeni bilet ister`);
    await realtime.close();
  }
});

// ── K10: ilişkisiz ResyncRequired ────────────────────────────────────────────────────────────

test('S4: a ResyncRequired for a NEW subscription join does not push the other live subscription into a full resync', async () => {
  const { realtime, binding } = setup({ autoReconnect: false });
  const socket = await openRealtime(realtime);
  const { joined: first } = await joinScene(realtime, binding, socket, sceneA, subscriptionA);
  snapshot(socket, subscriptionA);
  await tick();
  assert.equal(first.state, 'live');
  assert.equal(joinFrames(socket).length, 1);

  const second = realtime.join(binding.modules.drive, { sceneId: sceneB });
  const secondFrame = socket.sent.at(-1);
  assert.equal(secondFrame.type, 'Join');
  socket.receive({ type: 'Error', requestId: secondFrame.requestId, code: 'ResyncRequired', retryable: true });
  await assert.rejects(second, (error) => error instanceof CrxError && error.kind === ErrorKind.Realtime);
  await tick();
  assert.equal(first.state, 'live', 'ilişkisiz abonelik canlı kalır');
  assert.equal(joinFrames(socket).length, 2, 'yalnız A ve B join çerçeveleri; A için tam resync Join yok');
  await realtime.close();
});

test('S5: a ResyncRequired whose requestId matches nothing pending is ignored', async () => {
  const { realtime, binding } = setup({ autoReconnect: false });
  const socket = await openRealtime(realtime);
  const { joined } = await joinScene(realtime, binding, socket, sceneA, subscriptionA);
  snapshot(socket, subscriptionA);
  await tick();
  socket.receive({ type: 'Error', requestId: unrelatedRequest, code: 'ResyncRequired', retryable: true });
  await tick();
  assert.equal(joined.state, 'live');
  assert.equal(joinFrames(socket).length, 1, 'eşleşmeyen requestId hiçbir resync başlatmaz');
  await realtime.close();
});

test('S6: an uncorrelated ResyncRequired (durable forwarder) resyncs only subscriptions that hold a durable cursor', async () => {
  const { realtime, binding } = setup({ autoReconnect: false });
  const socket = await openRealtime(realtime);
  const { joined: durable } = await joinScene(realtime, binding, socket, sceneA, subscriptionA);
  socket.receive({ type: 'DurableRecovery', subscriptionId: subscriptionA, cursor, barrierSequence: '1', coveredEventIds: [] });
  snapshot(socket, subscriptionA);
  await tick();
  assert.equal(durable.cursor, cursor);
  const { joined: ephemeral } = await joinScene(realtime, binding, socket, sceneB, subscriptionB);
  snapshot(socket, subscriptionB);
  await tick();
  assert.equal(ephemeral.cursor, null);
  assert.equal(joinFrames(socket).length, 2);

  socket.receive({ type: 'Error', code: 'ResyncRequired', retryable: true });
  await tick();
  const joins = joinFrames(socket);
  assert.equal(joins.length, 3, 'yalnız durable abonelik için bir tam resync Join');
  assert.deepEqual(joins.at(-1).target, { kind: 'Scene', sceneId: sceneA });
  assert.equal(Object.hasOwn(joins.at(-1), 'cursor'), false, 'tam resync cursor taşımaz');
  assert.equal(durable.state, 'recovering');
  assert.equal(ephemeral.state, 'live', 'efemer abonelik etkilenmez');
  await realtime.close();
});

test('S8: createPlayerClient passes onIdleClose through to its realtime client', async () => {
  FakeWebSocket.instances.length = 0;
  const idle = [];
  const fetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/v1/auth/csrf') return new Response(JSON.stringify({ token: 'csrf-1' }), { status: 200, headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf-1' } });
    if (path === '/v1/auth/sign-in/guest') return new Response(JSON.stringify({ player: { id: player, is_guest: true }, tokens: { session_token: 'guest-session-secret' } }), { status: 200, headers: { 'content-type': 'application/json', 'x-csrf-token': 'csrf-2' } });
    if (path === '/v1/auth/session') return jsonResponse({ environment_id: env, player_id: player, session_id: '00000000-0000-0000-0000-000000000003' });
    if (path === '/v1/realtime/tickets') return jsonResponse({ ticket: 'one-use-ticket' });
    throw new Error(`unexpected path ${path}`);
  };
  const client = createPlayerClient({
    baseUrl: 'https://api.example.test', environmentId: env, fetch,
    realtime: { webSocket: (url, protocols) => new FakeWebSocket(url, protocols), heartbeatMs: 60_000, onIdleClose: (info) => idle.push(info) },
  });
  await client.session.signInGuest();
  const connecting = client.realtime.connect();
  await tick();
  const socket = FakeWebSocket.instances.at(-1);
  socket.open();
  socket.receive({ type: 'Ready', protocolVersion: 1, connectionId: connection, playerId: player, sessionEpoch: '7', authorityGeneration: '3' });
  await connecting;
  socket.close(4100, 'idle_timeout');
  assert.equal(client.realtime.state.status, 'idleClosed');
  assert.equal(idle.length, 1);
  assert.equal(isIdleClose(idle[0]), true);
  await client.dispose();
});
