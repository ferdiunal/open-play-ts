import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelayRoom, createRoomClient, ErrorKind } from '../dist/multiplayer.js';
import {
  FakeRelayServer, guest, guestScene, host, hostScene, joinAnswer, matchId, other, record, refusal, rejection, roomId, seat, settle, signedIn, stranger, summary, uuid,
} from './support/match-rig.mjs';
import { envelope, json } from './token-mode-helpers.mjs';

const BEAT = 'match.room.heartbeat';
const GET = 'match.room.get';
const beatAnswer = (seats, seatRev) => json({ version: '1', seats: seats.map(seat), ...(seatRev === undefined ? {} : { seatRev }) });
const detail = (extra = {}) => ({ room: summary(), hostSceneId: hostScene, guestSceneId: guestScene, seats: [seat(host), seat(guest)], seatRev: '2', ...extra });
const createAnswer = () => json({ version: '1', roomId, hostSceneId: hostScene, guestSceneId: guestScene });
const input = { name: 'Friday night', map: 'harbour', mode: 'five_v_five' };

async function client(messages = {}, playerId = host) {
  const rig = await signedIn({ playerId, messages });
  const rooms = createRoomClient({ player: rig.player, clock: rig.clock });
  return { ...rig, rooms, events: record(rooms), close: async () => { rooms.dispose(); await rig.player.dispose(); } };
}

test('the answers are typed, and ids are lower case', async () => {
  const rig = await client({
    'match.room.list': () => json({ rooms: [summary({ hasPassword: true, phase: 'paused', region: 'eu' })], nextBefore: '-5' }),
    'match.room.create': createAnswer,
    'match.room.join': () => json(joinAnswer({ hostPlayerId: host.toUpperCase() })),
    'match.room.quick_join': () => json(joinAnswer({ roomId: roomId.toUpperCase(), seatRev: undefined })),
    [GET]: () => json(detail()),
    'match.room.finish': () => json({ version: '1', sessionId: matchId }),
  });
  try {
    const page = await rig.rooms.list();
    assert.equal(page.nextBefore, -5n);
    assert.deepEqual([page.rooms[0].phase, page.rooms[0].hasPassword, page.rooms[0].createdAtMs, page.rooms[0].capacity], ['unknown', true, 1766650000000n, 10]);
    assert.deepEqual(await rig.rooms.create(input), { roomId, hostSceneId: hostScene, guestSceneId: guestScene });
    const joined = await rig.rooms.join(roomId.toUpperCase());
    assert.deepEqual([joined.roomId, joined.hostPlayerId, joined.seatRev, joined.seats.map(({ playerId }) => playerId)], [roomId, host, 2n, [host, guest]]);
    const quick = await rig.rooms.quickJoin();
    assert.deepEqual([quick.roomId, quick.seatRev], [roomId, null]);
    assert.equal((await rig.rooms.get(roomId)).room.name, 'Friday night');
  } finally { await rig.close(); }
});

test('the refusals of the server keep their reasons, and a missing relay plugin has its own', async () => {
  const rig = await client({
    'match.room.join': () => refusal('room_build_mismatch'),
    'match.room.create': () => refusal(null, 422, 'scene_target_unavailable'),
    'match.room.quick_join': () => refusal('no_open_room'),
    'match.room.list': () => json({ rooms: [{ roomId }] }),
  });
  try {
    const mismatch = await rejection(rig.rooms.join(roomId, { build: '1.4.0' }));
    assert.deepEqual([mismatch.kind, mismatch.status, mismatch.reason, mismatch.operation], [ErrorKind.Http, 422, 'room_build_mismatch', 'room_join']);
    assert.equal((await rejection(rig.rooms.create(input))).reason, 'relay_unavailable');
    assert.equal((await rejection(rig.rooms.quickJoin())).reason, 'no_open_room');
    // An answer that lacks what identifies a room cannot be used.
    assert.deepEqual([(await rejection(rig.rooms.list())).kind], [ErrorKind.Contract]);
  } finally { await rig.close(); }
});

test('quick join or create creates only when no room fits', async () => {
  const full = { ...input, build: '1.4.0', withParty: true, bots: 4, password: '1234' };
  const rig = await client({
    'match.room.quick_join': (_request, count) => count === 1 ? json(joinAnswer({ roomId })) : count === 2 ? refusal('no_open_room') : refusal('in_queue'),
    'match.room.create': createAnswer,
  });
  try {
    const joined = await rig.rooms.quickJoinOrCreate(full);
    assert.deepEqual([joined.created, joined.hostPlayerId], [false, host]);
    assert.deepEqual(rig.sent('match.room.quick_join')[0].body, { mode: 'five_v_five', map: 'harbour', build: '1.4.0', withParty: true });
    assert.equal(rig.sent('match.room.create').length, 0);
    assert.deepEqual(await rig.rooms.quickJoinOrCreate(full), { created: true, roomId, hostSceneId: hostScene, guestSceneId: guestScene });
    assert.deepEqual(rig.sent('match.room.create')[0].body, { ...full, botDifficulty: 'medium' });
    assert.equal((await rejection(rig.rooms.quickJoinOrCreate(full))).reason, 'in_queue');
    assert.equal(rig.sent('match.room.create').length, 1);
  } finally { await rig.close(); }
});

test('flags that are no booleans and results that cannot be right never leave the device', async () => {
  const rig = await client();
  const report = { playerId: host, team: 0, stats: { kills: 1, deaths: 0, assists: 0, score: 1 } };
  const result = { outcome: 'draw', durationMs: 1, teams: [{ team: 0, score: 0 }, { team: 1, score: 0 }], players: [report] };
  try {
    rig.api.requests.length = 0;
    assert.equal((await rejection(rig.rooms.join(roomId, { withParty: 'yes' }))).reason, 'invalid_option');
    assert.equal((await rejection(rig.rooms.list({ withoutPassword: 1 }))).reason, 'invalid_option');
    assert.equal((await rejection(rig.rooms.create({ ...input, botDifficulty: 'insane' }))).reason, 'invalid_bot_difficulty');
    for (const wrong of [
      { ...result, outcome: 'team2_win' }, { ...result, durationMs: 1.5 }, { ...result, teams: null }, undefined,
      { ...result, players: [{ ...report, stats: undefined }] }, { ...result, players: [{ ...report, playerId: 'me' }] },
    ]) assert.equal((await rejection(rig.rooms.finish(roomId, wrong))).reason, 'invalid_result');
    assert.equal(rig.api.requests.length, 0);
  } finally { await rig.close(); }
});

// ─── The heartbeat ──────────────────────────────────────────────────────────

test('the host beats at once and then every 5 seconds, with the phase of the moment', async () => {
  let phase = 'lobby';
  const rig = await client({ [BEAT]: (_request, count) => beatAnswer(count < 3 ? [host, guest] : [host], String(count)) });
  try {
    rig.rooms.startHeartbeat(roomId, { phase: () => phase, seats: () => [host, guest.toUpperCase(), guest, 'no id'] });
    assert.equal(rig.rooms.heartbeatRoomId, roomId);
    await rig.clock.advance(0);
    assert.deepEqual(rig.sent(BEAT).map(({ body }) => body), [{ roomId, phase: 'lobby', seats: [host, guest] }]);
    phase = 'live';
    await rig.clock.advance(4_999);
    assert.equal(rig.sent(BEAT).length, 1);
    await rig.clock.advance(1);
    assert.deepEqual(rig.sent(BEAT)[1].body, { roomId, phase: 'live', seats: [host, guest], seenSeatRev: '1' });
    assert.equal(rig.events.of('seats_changed').length, 1, 'the same seats are no change');
    await rig.clock.advance(5_000);
    assert.deepEqual(rig.events.of('seats_changed').map(({ seats }) => seats.map(({ playerId }) => playerId)), [[host, guest], [host]]);
    assert.equal(rig.rooms.seatRev, 3n);
  } finally { await rig.close(); }
});

test('an extra beat goes out at once, but never too many', async () => {
  const rig = await client({ [BEAT]: () => beatAnswer([host], '1') });
  try {
    assert.deepEqual([(await rejection(rig.rooms.heartbeatNow())).reason], ['not_heartbeating']);
    rig.rooms.startHeartbeat(roomId, { phase: () => 'live', seats: () => [host] });
    await rig.clock.advance(1_000);
    assert.equal((await rig.rooms.heartbeatNow()).seatRev, 1n);
    const throttled = await rejection(rig.rooms.heartbeatNow());
    assert.deepEqual([throttled.kind, throttled.reason], [ErrorKind.Backpressure, 'heartbeat_throttled']);
    await rig.clock.advance(4_999);
    assert.equal(rig.sent(BEAT).length, 2, 'the regular beat follows 5 seconds after the extra one');
    await rig.clock.advance(1);
    assert.equal(rig.sent(BEAT).length, 3);

    rig.api.requests.length = 0;
    for (let second = 0; second < 60; second++) { await rig.rooms.heartbeatNow().catch(() => undefined); await rig.clock.advance(1_000); }
    assert.ok(rig.sent(BEAT).length <= 24, `${rig.sent(BEAT).length} beats a minute`);
  } finally { await rig.close(); }
});

test('a beat that is on its way is not followed by another, and one the server pushed back on waits', async () => {
  let answer;
  const rig = await client({
    [BEAT]: (_request, count) => count === 1 ? new Promise((resolve) => { answer = resolve; }) : count === 2 ? refusal(null, 429, 'rate_limited') : beatAnswer([host], '1'),
  });
  try {
    rig.rooms.startHeartbeat(roomId, { phase: () => 'live', seats: () => [host] });
    await rig.clock.advance(7_000);
    assert.equal(rig.sent(BEAT).length, 1);
    assert.equal((await rejection(rig.rooms.heartbeatNow())).reason, 'heartbeat_in_flight');
    answer(beatAnswer([host], '1'));
    await rig.clock.advance(1);
    assert.equal(rig.sent(BEAT).length, 2);
    assert.deepEqual(rig.events.of('heartbeat_failed').map(({ error }) => [error.status, error.attempts]), [[429, 1]]);
    assert.equal((await rejection(rig.rooms.heartbeatNow())).reason, 'heartbeat_backing_off');
    await rig.clock.advance(5_000);
    assert.equal(rig.sent(BEAT).length, 3);
    await rig.rooms.heartbeatNow();
    assert.equal(rig.sent(BEAT).length, 4);
  } finally { await rig.close(); }
});

test('a beat that fails is reported once, not repeated, and the next one follows; a room that is gone ends it', async () => {
  const rig = await client({ [BEAT]: (_request, count) => count === 1 ? refusal(null, 503, 'unavailable') : count === 2 ? beatAnswer([host], '1') : refusal('not_host') });
  try {
    rig.rooms.startHeartbeat(roomId, { phase: () => 'live', seats: () => [host] });
    await rig.clock.advance(4_000);
    assert.equal(rig.sent(BEAT).length, 1);
    await rig.clock.advance(6_000);
    assert.equal(rig.sent(BEAT).length, 3);
    assert.deepEqual(rig.events.map(({ type, error }) => [type, error?.reason ?? error?.status]), [['heartbeat_failed', 503], ['seats_changed', undefined], ['heartbeat_failed', 'not_host']]);
    assert.equal(rig.rooms.heartbeatRoomId, null);
    await rig.clock.advance(20_000);
    assert.equal(rig.sent(BEAT).length, 3);
  } finally { await rig.close(); }
});

test('a phase or seats the game cannot give are reported and not sent', async () => {
  let phase = () => 'finished';
  const rig = await client({ [BEAT]: () => beatAnswer([host], '1') });
  try {
    rig.rooms.startHeartbeat(roomId, { phase: () => phase(), seats: () => [host] });
    await rig.clock.advance(0);
    phase = () => { throw new Error('mine'); };
    await rig.clock.advance(5_000);
    phase = () => 'live';
    await rig.clock.advance(5_000);
    assert.deepEqual(rig.events.of('heartbeat_failed').map(({ error }) => error.reason), ['invalid_phase', 'invalid_phase']);
    assert.equal(rig.sent(BEAT).length, 1);
    rig.rooms.startHeartbeat(roomId, { phase: () => 'live', seats: () => { throw new Error('mine'); } });
    await rig.clock.advance(0);
    assert.equal(rig.events.at(-1).error.reason, 'invalid_seats');
    assert.equal(rig.sent(BEAT).length, 1, 'a list that failed must not empty the room');
  } finally { await rig.close(); }
  const invalid = await client();
  try {
    assert.throws(() => invalid.rooms.startHeartbeat('x', { phase: () => 'live', seats: () => [] }), (error) => error.reason === 'invalid_room_id');
    assert.throws(() => invalid.rooms.startHeartbeat(roomId, { phase: () => 'live' }), (error) => error.reason === 'invalid_argument');
    assert.throws(() => invalid.rooms.startHeartbeat(roomId, { seats: () => [] }), (error) => error.reason === 'invalid_argument');
  } finally { await invalid.close(); }
});

test('closing, leaving and finishing hold the beats and end the heartbeat only when they worked', async () => {
  const end = {};
  const slow = (name) => () => new Promise((resolve) => { end[name] = resolve; });
  const rig = await client({ [BEAT]: () => beatAnswer([host], '1'), 'match.room.close': slow('close'), 'match.room.leave': () => refusal(null, 400, 'bad_request'), 'match.room.finish': () => refusal('room_closed') });
  const start = async () => { rig.rooms.startHeartbeat(roomId, { phase: () => 'live', seats: () => [host] }); await rig.clock.advance(0); };
  try {
    await start();
    const closing = rig.rooms.close(roomId.toUpperCase());
    await rig.clock.advance(9_000);
    assert.equal(rig.sent(BEAT).length, 1, 'no beat overtakes the end of the room');
    assert.equal((await rejection(rig.rooms.heartbeatNow())).reason, 'room_busy');
    end.close(json({ version: '1' }));
    await closing;
    assert.equal(rig.rooms.heartbeatRoomId, null);

    await start();
    await rejection(rig.rooms.leave(roomId));
    assert.equal(rig.rooms.heartbeatRoomId, roomId, 'the room still needs its host');
    await rig.clock.advance(5_000);
    assert.equal(rig.sent(BEAT).length, 3);
    const report = { playerId: host, team: 0, stats: { kills: 0, deaths: 0, assists: 0, score: 0 } };
    await rejection(rig.rooms.finish(roomId, { outcome: 'draw', durationMs: 1, teams: [{ team: 0, score: 0 }, { team: 1, score: 0 }], players: [report] }));
    assert.equal(rig.rooms.heartbeatRoomId, null, 'the room is gone');
    await rig.rooms.leave(uuid('c2')).catch(() => undefined);
  } finally { await rig.close(); }
});

test('an answer that comes after the heartbeat was stopped or that is older than one before changes nothing', async () => {
  let answer;
  const rig = await client({
    [BEAT]: (_request, count) => count === 1 ? beatAnswer([host, guest], '5') : count === 2 ? beatAnswer([host], '4') : new Promise((resolve) => { answer = resolve; }),
    [GET]: () => json(detail({ seats: [seat(host), seat(guest), seat(other)], seatRev: '9' })),
  });
  try {
    rig.rooms.startHeartbeat(roomId, { phase: () => 'live', seats: () => [host] });
    await rig.clock.advance(5_000);
    assert.deepEqual([rig.rooms.seats.length, rig.rooms.seatRev], [2, 5n]);
    await rig.rooms.get(roomId);
    assert.deepEqual([rig.rooms.seats.length, rig.rooms.seatRev, rig.events.length], [3, 9n, 2], 'the answer of get counts like a beat');
    await rig.clock.advance(5_000);
    assert.equal(rig.sent(BEAT)[2].body.seenSeatRev, '9');
    rig.rooms.stopHeartbeat();
    answer(beatAnswer([host], '10'));
    await settle();
    assert.deepEqual([rig.events.length, rig.rooms.seats.length], [2, 0]);
  } finally { await rig.close(); }
});

test('the heartbeat and a relay room work together', async () => {
  const server = new FakeRelayServer(host);
  const seats = [host, guest];
  const rig = await signedIn({ playerId: host, messages: { [BEAT]: (_request, count) => beatAnswer(seats, String(count)) }, realtime: { webSocket: server.factory } });
  const rooms = createRoomClient({ player: rig.player, clock: rig.clock });
  const relay = createRelayRoom({ player: rig.player, clock: rig.clock });
  const events = record(relay);
  try {
    await relay.join({ hostSceneId: hostScene, guestSceneId: guestScene, hostPlayerId: host, seats: [host] });
    rooms.startHeartbeat(roomId, { phase: () => 'live', relay });
    await rig.clock.advance(0);
    assert.deepEqual(rig.sent(BEAT)[0].body.seats, [host]);
    assert.deepEqual(relay.seats(), [host, guest], 'the answer seats the guest');

    // A guest the host does not know yet is let in by an extra beat.
    server.publish(guestScene, other, { body: 'hello' });
    await settle();
    assert.deepEqual(events, [{ type: 'unseated_input', playerId: other }]);
    seats.push(other);
    await rooms.heartbeatNow();
    server.publish(guestScene, other, { body: 'again' });
    await settle();
    assert.deepEqual(events.at(-1), { type: 'guest_input', playerId: other, body: 'again' });

    // The guests go silent, so the beats no longer name them.
    await rig.clock.advance(12_000);
    assert.deepEqual(new Set(events.of('peer_silent').map(({ playerId }) => playerId)), new Set([guest, other]));
    assert.deepEqual(rig.sent(BEAT).at(-1).body.seats, [host]);

    // The relay room is lost: the seats of the latest answer keep the guests in the room.
    seats.splice(2);
    await rig.clock.advance(5_000);
    relay.leave();
    await rig.clock.advance(5_000);
    assert.deepEqual(rig.sent(BEAT).at(-1).body.seats, [host, guest]);
  } finally { rooms.dispose(); relay.dispose(); await rig.player.dispose(); }
});

test('a token that expires during a match is renewed without ending it', async () => {
  const server = new FakeRelayServer(host);
  const renewed = () => { const body = envelope(2); body.player.id = host; return json(body); };
  const rig = await signedIn({
    playerId: host, realtime: { webSocket: server.factory }, routes: { '/v1/auth/refresh': renewed },
    messages: { [BEAT]: (request) => request.headers.get('authorization') === 'Bearer s-1' ? json({ code: 'unauthorized' }, 401) : beatAnswer([host, guest], '1') },
  });
  const rooms = createRoomClient({ player: rig.player, clock: rig.clock });
  const relay = createRelayRoom({ player: rig.player, clock: rig.clock });
  const events = record(relay);
  try {
    await relay.join({ hostSceneId: hostScene, guestSceneId: guestScene, hostPlayerId: host, seats: [host] });
    rooms.startHeartbeat(roomId, { phase: () => 'live', relay });
    await rig.clock.advance(0);
    assert.deepEqual(rig.sent(BEAT).map((request) => request.headers.get('authorization')), ['Bearer s-1', 'Bearer s-2']);
    assert.equal(new Set(rig.sent(BEAT).map((request) => request.headers.get('idempotency-key'))).size, 1);
    assert.deepEqual([relay.joined, relay.seats(), server.sockets.length, events.length], [true, [host, guest], 1, 0]);
  } finally { rooms.dispose(); relay.dispose(); await rig.player.dispose(); }
});

// ─── The seat watch ─────────────────────────────────────────────────────────

test('the seat watch reports a lost seat once', async () => {
  for (const lost of [() => json(detail({ seats: [seat(host)] })), () => refusal('not_seated')]) {
    const rig = await client({ [GET]: (_request, count) => count < 3 ? json(detail()) : lost() }, guest);
    try {
      rig.rooms.startSeatWatch(roomId.toUpperCase());
      await rig.clock.advance(9_999);
      assert.equal(rig.sent(GET).length, 0);
      await rig.clock.advance(10_001);
      assert.deepEqual([rig.sent(GET).length, rig.events.length], [2, 0]);
      await rig.clock.advance(60_000);
      assert.deepEqual(rig.events, [{ type: 'seat_lost', roomId }]);
      assert.deepEqual([rig.sent(GET).length, rig.rooms.watchedRoomId], [3, null]);
    } finally { await rig.close(); }
  }
});

test('the seat watch reports a room that is gone, and forgives everything that can pass', async () => {
  const rig = await client({
    [GET]: (_request, count) => [() => refusal(null, 503, 'unavailable'), () => refusal(null, 429, 'rate_limited'), () => { throw new TypeError('reset'); }, () => refusal('room_closed')][count - 1](),
  }, guest);
  try {
    rig.rooms.startSeatWatch(roomId);
    await rig.clock.advance(30_000);
    assert.deepEqual([rig.sent(GET).length, rig.events.length], [3, 0], 'a look is not repeated');
    await rig.clock.advance(10_000);
    assert.deepEqual(rig.events, [{ type: 'room_lost', roomId, reason: 'room_closed' }]);
  } finally { await rig.close(); }
  const finished = await client({ [GET]: () => json(detail({ room: summary({ phase: 'finished' }) })) }, guest);
  try {
    finished.rooms.startSeatWatch(roomId);
    await finished.clock.advance(10_000);
    assert.deepEqual(finished.events, [{ type: 'room_lost', roomId, reason: 'room_closed' }]);
  } finally { await finished.close(); }
});

test('the seat watch looks for the player it was given and ends with the room', async () => {
  const rig = await client({ [GET]: () => json(detail()), 'match.room.leave': () => json({ version: '1' }) }, guest);
  try {
    assert.throws(() => rig.rooms.startSeatWatch('x'), (error) => error.reason === 'invalid_room_id');
    assert.throws(() => rig.rooms.startSeatWatch(roomId, { playerId: 'x' }), (error) => error.reason === 'invalid_player_id');
    rig.rooms.startSeatWatch(roomId, { playerId: stranger.toUpperCase() });
    await rig.clock.advance(10_000);
    assert.deepEqual(rig.events, [{ type: 'seat_lost', roomId }]);
    rig.rooms.startSeatWatch(roomId);
    await rig.rooms.leave(roomId);
    assert.equal(rig.rooms.watchedRoomId, null);
    await rig.clock.advance(30_000);
    assert.equal(rig.sent(GET).length, 1);
    assert.equal(rig.clock.pending, 0);
  } finally { await rig.close(); }
});
