import test from 'node:test';
import assert from 'node:assert/strict';
import { createMatchClient, createRoomClient, createRelayRoom, ErrorKind, RELAY_MAX_BODY_BYTES, RELAY_SILENCE_MS } from '../dist/multiplayer.js';
import {
  FakeRelayServer, guestScene, host, hostScene, joinAnswer, matchId, record, rejection, roomId, seat, settle, signedIn, summary, uuid, vectors,
} from './support/match-rig.mjs';
import { json } from './token-mode-helpers.mjs';

const { cases } = vectors('match-rooms.json');
const relay = vectors('relay.json');

/** The answer that satisfies the decoder of each message. */
const answers = {
  'match.room.list': { rooms: [] },
  'match.room.create': { version: '1', roomId, hostSceneId: hostScene, guestSceneId: guestScene },
  'match.room.join': joinAnswer(),
  'match.room.quick_join': joinAnswer({ roomId }),
  'match.room.get': { room: summary(), hostSceneId: hostScene, guestSceneId: guestScene, seats: [seat(host)], seatRev: '2' },
  'match.room.finish': { version: '1', sessionId: matchId },
  'match.room.heartbeat': { version: '1', seats: [], seatRev: '2' },
  'match.session.ticket.get': { ticket: 'opmt1.a.b', endpoint: { enet: 'host:1' }, expiresAtMs: '5' },
  'match.player.state.get': { state: 'idle', penaltyUntilMs: '0', banUntilMs: '0', serverNowMs: '5' },
  'match.report.create': { version: '1', reportId: uuid('e1') },
};

/** How a call of the vectors is made with this SDK. */
const calls = {
  'rooms.list': ({ rooms }, args) => rooms.list(args),
  'rooms.create': ({ rooms }, args) => rooms.create(args),
  'rooms.join': ({ rooms }, { roomId: id, ...input }) => rooms.join(id, input),
  'rooms.quickJoin': ({ rooms }, args) => rooms.quickJoin(args),
  'rooms.leave': ({ rooms }, args) => rooms.leave(args.roomId),
  'rooms.get': ({ rooms }, args) => rooms.get(args.roomId),
  'rooms.close': ({ rooms }, args) => rooms.close(args.roomId),
  'rooms.kick': ({ rooms }, args) => rooms.kick(args.roomId, args.playerId),
  'rooms.finish': ({ rooms }, args) => rooms.finish(args.roomId, args.result),
  'match.partyCreate': ({ match }, args) => match.partyCreate(args.mode),
  'match.partyJoin': ({ match }, args) => match.partyJoin(args.code),
  'match.partyLeave': ({ match }) => match.partyLeave(),
  'match.partyKick': ({ match }, args) => match.partyKick(args.playerId),
  'match.queueJoin': ({ match }, args) => match.queueJoin(args.mode, args.regions),
  'match.queueLeave': ({ match }) => match.queueLeave(),
  'match.accept': ({ match }, args) => match.accept(args.sessionId),
  'match.decline': ({ match }, args) => match.decline(args.sessionId),
  'match.sessionCurrent': ({ match }) => match.sessionCurrent(),
  'match.ticketGet': ({ match }, args) => match.ticketGet(args.sessionId),
  'match.playerState': ({ match }) => match.poll(),
  'match.historyList': ({ match }, args) => match.historyList(args.before),
  'match.ratingGet': ({ match }, args) => match.ratingGet(args.mode),
  'match.ladderList': ({ match }, args) => match.ladderList(args.mode),
  'match.reportPlayer': ({ match }, args) => match.reportPlayer(args),
  // The body of a beat, with the revision an answer of `get` reported before.
  'payload.heartbeat': async ({ rig }, args) => {
    // A room client of its own: it has seen no seats of this room yet.
    const rooms = createRoomClient({ player: rig.player, clock: rig.clock });
    if (args.seenSeatRev !== undefined) {
      rig.seatRev = args.seenSeatRev;
      await rooms.get(args.roomId);
      rig.api.requests.length = 0;
    }
    rooms.startHeartbeat(args.roomId, { phase: () => args.phase, seats: () => args.seats });
    await rig.clock.advance(0);
    rooms.dispose();
  },
};

test('every call sends the shared body or is refused before the network', async () => {
  const kinds = { query: 'queries', command: 'commands' };
  const messages = Object.fromEntries([...new Set(cases.map(({ message }) => message).filter(Boolean)), 'match.room.get']
    .map((message) => [message, () => json(message === 'match.room.get' && rig.seatRev ? { ...answers[message], seatRev: rig.seatRev } : answers[message] ?? { version: '1' })]));
  const rig = await signedIn({ messages });
  const rooms = createRoomClient({ player: rig.player, clock: rig.clock });
  const match = createMatchClient({ player: rig.player, clock: rig.clock });
  try {
    assert.ok(cases.length > 60);
    for (const { call, args, kind, message, body, refused } of cases) {
      const label = `${call} ${JSON.stringify(args)}`;
      assert.ok(calls[call], `no call for ${call}`);
      rig.api.requests.length = 0;
      const made = calls[call]({ rig, rooms, match }, args);
      if (refused !== undefined) {
        const error = await rejection(made);
        assert.deepEqual([error.kind, error.reason, rig.api.requests.length], [ErrorKind.Contract, refused, 0], label);
        continue;
      }
      await made;
      match.stopPolling();
      assert.equal(rig.api.requests.length, 1, label);
      const [request] = rig.api.requests;
      assert.equal(request.path, `/v1/plugins/match/${kinds[kind]}/${message}.input`, label);
      assert.deepEqual(request.body, body, label);
      assert.equal(request.headers.get('x-crx-message-type'), `${message}.input`);
      assert.equal(request.headers.get('x-crx-schema-version'), '1');
      assert.equal(request.headers.has('idempotency-key'), kind === 'command', label);
    }
  } finally {
    rooms.dispose(); match.dispose(); await rig.player.dispose();
  }
});

/** A relay room of a player, joined over the fake server. */
async function relayRoom(self) {
  const server = new FakeRelayServer(self);
  const rig = await signedIn({ playerId: self, realtime: { webSocket: server.factory } });
  const room = createRelayRoom({ player: rig.player, clock: rig.clock });
  await room.join({ hostSceneId: hostScene, guestSceneId: guestScene, hostPlayerId: relay.host, seats: relay.seats });
  return { ...rig, server, room, events: record(room), close: async () => { room.dispose(); await rig.player.dispose(); } };
}

test('a relay room hears exactly what the shared table says', async () => {
  assert.deepEqual([RELAY_MAX_BODY_BYTES, RELAY_SILENCE_MS], [relay.maxBodyBytes, relay.silenceMs]);
  const selves = new Set(relay.deliveries.map(({ self }) => self));
  assert.ok(selves.size > 1);
  for (const self of selves) {
    const rig = await relayRoom(self);
    try {
      for (const delivery of relay.deliveries.filter((entry) => entry.self === self)) {
        rig.events.length = 0;
        await rig.clock.advance(relay.unseatedReportIntervalMs);
        rig.events.length = 0;
        rig.server.publish(delivery.scene === 'host' ? hostScene : guestScene, delivery.sender, delivery.payload);
        await settle(1);
        const sender = delivery.sender.toLowerCase();
        const expected = {
          nothing: [],
          host_state: [{ type: 'host_state', body: delivery.payload?.body }],
          guest_input: [{ type: 'guest_input', playerId: sender, body: delivery.payload?.body }],
          unseated: [{ type: 'unseated_input', playerId: sender }],
        }[delivery.expect];
        assert.deepEqual(rig.events.filter(({ type }) => type !== 'peer_silent'), expected, JSON.stringify(delivery));
        assert.equal(rig.room.joined, true, `the room stays: ${JSON.stringify(delivery)}`);
      }
    } finally { await rig.close(); }
  }
});

test('a relay room sends exactly the bodies of the shared table', async () => {
  const rig = await relayRoom(relay.host);
  try {
    for (const { unit, count, sends } of relay.bodies) {
      const body = unit.repeat(count);
      const before = rig.server.inputs.length;
      assert.equal(rig.room.publishInput(body), sends, `${count} x ${unit}`);
      await rig.clock.advance(1_000);
      assert.equal(rig.server.inputs.length - before, sends ? 1 : 0);
      if (sends) assert.equal(rig.server.inputs.at(-1).payload.body, body);
    }
  } finally { await rig.close(); }
});
