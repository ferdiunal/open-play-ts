import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelayRoom, ErrorKind } from '../dist/multiplayer.js';
import { FakeRelayServer, guest, guestScene, host, hostScene, joinAnswer, other, record, rejection, settle, signedIn, stranger } from './support/match-rig.mjs';

const target = { hostSceneId: hostScene, guestSceneId: guestScene, hostPlayerId: host, seats: [host, guest] };

/** A relay room of a player; `join: false` leaves the joining to the test. */
async function relayRoom(self = guest, { join = true, realtime = {} } = {}) {
  const server = new FakeRelayServer(self);
  const rig = await signedIn({ playerId: self, realtime: { webSocket: server.factory, ...realtime } });
  const room = createRelayRoom({ player: rig.player, clock: rig.clock });
  const events = record(room);
  if (join) await room.join(target);
  return { ...rig, server, room, events, close: async () => { room.dispose(); await rig.player.dispose(); } };
}

test('an input goes into an empty scene that never sent a state', async () => {
  const rig = await relayRoom(guest, { join: false });
  try {
    // The answer of a room join fits as it is.
    await rig.room.join(joinAnswer());
    assert.deepEqual([rig.room.joined, rig.room.hasRoom, rig.room.isHost, rig.room.hostPlayerId, rig.room.seats()], [true, true, false, host, [host, guest]]);
    assert.deepEqual(rig.server.joins.map(({ sceneId }) => sceneId), [hostScene, guestScene]);
    assert.equal(rig.room.publishInput('{"n":1}'), true);
    await settle();
    const [frame] = rig.server.inputs;
    assert.deepEqual([frame.messageType, frame.subscriptionId, frame.inputSeq, frame.payload], ['relay.channel.publish', rig.server.subscription(guestScene), '1', { body: '{"n":1}' }]);
    assert.equal(rig.server.sockets.length, 1);
  } finally { await rig.close(); }
});

test('a guest hears the host on the host scene and the others on the guest scene, never itself', async () => {
  const rig = await relayRoom(guest);
  try {
    rig.server.publish(hostScene, host.toUpperCase(), { body: 'state' });
    rig.server.publish(hostScene, other, { body: 'not the host' });
    rig.server.publish(guestScene, guest, { body: 'echo' });
    rig.server.publish(guestScene, stranger, { body: 'no seat' });
    rig.room.setSeats([guest, other]);
    rig.server.publish(guestScene, other, { body: 'input' });
    for (const payload of [{ body: 5 }, { body: '' }, {}, null, 'text', [1]]) rig.server.publish(guestScene, other, payload);
    await settle();
    assert.deepEqual(rig.events, [
      { type: 'host_state', body: 'state' }, { type: 'unseated_input', playerId: stranger }, { type: 'guest_input', playerId: other, body: 'input' },
    ]);
    assert.equal(rig.room.joined, true);
  } finally { await rig.close(); }
});

test('only the host publishes the state, and the host always holds a seat', async () => {
  const rig = await relayRoom(host);
  try {
    assert.equal(rig.room.isHost, true);
    assert.equal(rig.room.publishState('s'), true);
    assert.equal(rig.room.publishInput('i'), true);
    await settle();
    assert.deepEqual(rig.server.inputs.map(({ subscriptionId }) => subscriptionId), [rig.server.subscription(hostScene), rig.server.subscription(guestScene)]);
    rig.room.setSeats([]);
    assert.deepEqual(rig.room.seats(), [host]);
  } finally { await rig.close(); }
  const asGuest = await relayRoom(guest);
  try {
    assert.equal(asGuest.room.publishState('s'), false);
    assert.deepEqual([asGuest.room.lastError.reason, asGuest.room.droppedBodies], ['not_host', 1]);
  } finally { await asGuest.close(); }
});

test('a body that cannot be sent is dropped and says why', async () => {
  const rig = await relayRoom(host);
  try {
    for (const [body, reason] of [['', 'empty_body'], [5, 'empty_body'], ['x'.repeat(3_073), 'body_too_large'], ['ç'.repeat(1_537), 'body_too_large'], ['"'.repeat(3_000), 'input_too_large'], ['\ud800', 'invalid_body']]) {
      assert.equal(rig.room.publishInput(body), false);
      assert.equal(rig.room.lastError.reason, reason);
    }
    assert.equal(rig.server.inputs.length, 0);
    // Nobody answers: 8 inputs may wait, the ninth is dropped.
    rig.server.answersInputs = false;
    const sent = Array.from({ length: 10 }, () => rig.room.publishInput('x'));
    assert.deepEqual(sent, [...Array(8).fill(true), false, false]);
    assert.deepEqual([rig.room.lastError.kind, rig.room.lastError.reason], [ErrorKind.Backpressure, 'input_window_full']);
    assert.equal(rig.room.publishState('x'), true, 'the other channel has its own window');
  } finally { await rig.close(); }
});

test('nothing is sent before joining and after leaving', async () => {
  const rig = await relayRoom(host, { join: false });
  try {
    assert.equal(rig.room.publishState('x'), false);
    assert.equal(rig.room.lastError.reason, 'not_joined');
    await rig.room.join(target);
    rig.room.leave();
    await settle();
    assert.equal(rig.room.publishInput('x'), false);
    assert.deepEqual([rig.room.hasRoom, rig.room.joined, rig.room.seats(), rig.server.leaves.length], [false, false, [], 2]);
    assert.deepEqual(rig.events, [], 'leaving is no loss');
    await rig.room.join(target);
    assert.equal(rig.room.joined, true, 'the room can be joined again');
  } finally { await rig.close(); }
});

test('joining checks its arguments and refuses a second join', async () => {
  const rig = await relayRoom(host, { join: false });
  try {
    for (const wrong of [{ hostSceneId: 'x' }, { guestSceneId: hostScene }, { hostPlayerId: '' }, { seats: ['x'] }]) {
      assert.equal((await rejection(rig.room.join({ ...target, ...wrong }))).reason, 'invalid_argument');
    }
    const joining = rig.room.join(target);
    assert.equal((await rejection(rig.room.join(target))).reason, 'already_joined');
    await joining;
    assert.equal((await rejection(rig.room.join(target))).reason, 'already_joined');
  } finally { await rig.close(); }
});

test('a join joins both scenes or none', async () => {
  const rig = await relayRoom(guest, { join: false });
  try {
    rig.server.onJoin = (joined) => joined.sceneId === guestScene ? { type: 'Error', requestId: joined.requestId, code: 'CapacityExceeded', retryable: true } : undefined;
    const full = await rejection(rig.room.join(target));
    assert.deepEqual([full.kind, full.reason], [ErrorKind.Realtime, 'room_unavailable']);
    await settle();
    assert.deepEqual([rig.room.hasRoom, rig.server.leaves.length], [false, 1], 'the scene that opened is given back');

    rig.server.onJoin = (joined) => ({ type: 'Error', requestId: joined.requestId, code: 'PermissionDenied', retryable: false });
    assert.equal((await rejection(rig.room.join(target))).reason, 'permission_denied');
    rig.server.onJoin = null;
    await rig.room.join(target);
    assert.equal(rig.room.joined, true);
  } finally { await rig.close(); }
});

test('a join that nobody answers ends, and one that is given up gives back what still arrives', async () => {
  const rig = await relayRoom(guest, { join: false });
  try {
    rig.server.onJoin = () => null;
    const waiting = rejection(rig.room.join(target));
    await rig.clock.advance(10_000);
    assert.equal((await waiting).kind, ErrorKind.Timeout);
    assert.equal(rig.room.hasRoom, false);
  } finally { await rig.close(); }

  const left = await relayRoom(guest, { join: false });
  try {
    const held = [];
    left.server.onJoin = (joined) => { held.push(joined); return null; };
    const waiting = rejection(left.room.join(target));
    await settle();
    left.room.leave();
    assert.deepEqual([(await waiting).kind], [ErrorKind.Cancelled]);
    for (const { requestId, subscriptionId, sceneId } of held) left.server.socket.receive({ type: 'Joined', requestId, subscriptionId, target: { kind: 'Scene', sceneId } });
    await settle();
    assert.equal(left.server.leaves.length, held.length);
    const controller = new AbortController();
    const aborted = rejection(left.room.join(target, { signal: controller.signal }));
    controller.abort();
    assert.equal((await aborted).kind, ErrorKind.Cancelled);
  } finally { await left.close(); }
});

test('an unseated sender is reported once a second, a seat lets it in and a lost seat shuts it out', async () => {
  const rig = await relayRoom(host);
  const say = async () => { rig.server.publish(guestScene, other, { body: 'x' }); await settle(1); };
  try {
    await say(); await say();
    await rig.clock.advance(999);
    await say();
    assert.equal(rig.events.of('unseated_input').length, 1);
    await rig.clock.advance(1);
    await say();
    assert.equal(rig.events.of('unseated_input').length, 2);
    rig.room.setSeats([guest, other.toUpperCase(), 'nobody']);
    await say();
    assert.equal(rig.events.of('guest_input').length, 1);
    rig.room.setSeats([guest]);
    await rig.clock.advance(1_000);
    await say();
    assert.deepEqual([rig.events.of('guest_input').length, rig.events.of('unseated_input').length], [1, 3]);
  } finally { await rig.close(); }
});

test('a silent player is reported once after 6 seconds, until it is heard again', async () => {
  const rig = await relayRoom(host);
  try {
    await rig.clock.advance(3_000);
    rig.server.publish(guestScene, guest, { body: 'x' });
    await rig.clock.advance(3_000);
    rig.room.setSeats([guest, other]);
    await rig.clock.advance(2_999);
    assert.deepEqual(rig.events.of('peer_silent'), []);
    await rig.clock.advance(1);
    assert.deepEqual(rig.events.of('peer_silent'), [{ type: 'peer_silent', playerId: guest }]);
    assert.deepEqual([rig.room.silentSeats(), rig.room.activeSeats().toSorted()], [[guest], [host, other]]);
    await rig.clock.advance(3_000);
    assert.deepEqual(rig.events.of('peer_silent').map(({ playerId }) => playerId), [guest, other], 'the clock of a new seat starts with the seat');
    rig.server.publish(guestScene, guest, { body: 'back' });
    await settle();
    assert.deepEqual(rig.room.activeSeats().toSorted(), [host, guest]);
    await rig.clock.advance(6_000);
    assert.equal(rig.events.of('peer_silent').length, 3);
  } finally { await rig.close(); }
  const asGuest = await relayRoom(guest);
  try {
    asGuest.room.setSeats([guest, other]);
    await asGuest.clock.advance(20_000);
    assert.deepEqual(asGuest.events, [{ type: 'peer_silent', playerId: host }], 'a guest watches the host only');
  } finally { await asGuest.close(); }
});

test('the room survives a lost connection, and the silence of that time is nobody\'s', async () => {
  const rig = await relayRoom(host, { realtime: { reconnectBaseMs: 8_000 } });
  try {
    await rig.clock.advance(3_000);
    rig.server.socket.close(1006, '');
    assert.deepEqual([rig.room.joined, rig.room.hasRoom, rig.room.publishInput('x')], [false, true, false]);
    assert.equal(rig.room.lastError.kind, ErrorKind.Realtime);
    await rig.clock.advance(8_000);
    assert.deepEqual([rig.server.sockets.length, rig.room.joined], [2, true]);
    assert.deepEqual(rig.events, []);
    rig.server.publish(guestScene, guest, { body: 'x' }, { streamEpoch: '2', revision: '1' });
    assert.equal(rig.room.publishState('x'), true);
    await settle();
    assert.equal(rig.events.of('guest_input').length, 1);
    await rig.clock.advance(6_500);
    assert.equal(rig.events.of('peer_silent').length, 1);
  } finally { await rig.close(); }
});

test('a scene that is refused after a reconnect ends the room once', async () => {
  const rig = await relayRoom(guest, { realtime: { reconnectBaseMs: 100 } });
  try {
    rig.server.onJoin = (joined) => ({ type: 'Error', requestId: joined.requestId, code: 'PermissionDenied', retryable: false });
    rig.server.socket.close(1006, '');
    await rig.clock.advance(200);
    assert.deepEqual(rig.events.map(({ type, reason }) => [type, reason]), [['room_lost', 'permission_denied']]);
    assert.deepEqual([rig.room.hasRoom, rig.room.joined], [false, false]);
  } finally { await rig.close(); }
});

test('signing out ends the room, and a disposed room cannot be joined', async () => {
  const rig = await relayRoom(guest);
  try {
    await rig.player.session.logout().catch(() => undefined);
    await settle();
    assert.equal(rig.events.of('room_lost').length, 1);
    assert.equal(rig.room.hasRoom, false);
    assert.equal((await rejection(rig.room.join(target))).reason, 'not_signed_in');
    rig.room.dispose();
    assert.equal((await rejection(rig.room.join(target))).kind, ErrorKind.Disposed);
    assert.throws(() => createRelayRoom({}), (error) => error.kind === ErrorKind.Configuration);
  } finally { await rig.close(); }
});
