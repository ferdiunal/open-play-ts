import test from 'node:test';
import assert from 'node:assert/strict';
import { createMatchClient, ErrorKind } from '../dist/multiplayer.js';
import { guest, host, matchId, record, refusal, rejection, roomId, signedIn, uuid } from './support/match-rig.mjs';
import { json } from './token-mode-helpers.mjs';

const STATE = 'match.player.state.get';
const state = (value, extra = {}) => ({ state: value, penaltyUntilMs: '0', banUntilMs: '0', serverNowMs: '1766650000000', ...extra });
const session = (value, extra = {}) => ({
  sessionId: matchId, state: value, mode: 'ranked_5v5', map: 'harbour', acceptDeadlineMs: '1766650020000', accepted: false, acceptedCount: 3, playerCount: 10, ...extra,
});
const party = { partyId: uuid('f1'), code: 'K7MPQ2', leaderId: guest, mode: 'ranked_5v5', capacity: 5, members: [guest] };
const queue = { mode: 'ranked_5v5', region: 'eu', enqueuedAtMs: '1766650000000', waitMs: '1500', players: 1 };

/** A match client whose looks answer with the entries of `looks`, the last one for ever. */
async function client(looks = [], messages = {}) {
  const rig = await signedIn({
    messages: {
      [STATE]: (_request, count) => {
        const look = looks[Math.min(count, looks.length) - 1];
        return typeof look === 'function' ? look() : json(look);
      },
      ...messages,
    },
  });
  const match = createMatchClient({ player: rig.player, clock: rig.clock });
  return { ...rig, match, events: record(match), close: async () => { match.dispose(); await rig.player.dispose(); } };
}

test('from the queue to a match that is ready: every event once, then the polling rests', async () => {
  const rig = await client([
    state('queued', { queue }), state('queued', { queue: { ...queue, waitMs: '3500' } }),
    state('accepting', { session: session('accepting') }), state('accepting', { session: session('accepting', { accepted: true, acceptedCount: 10 }) }),
    state('in_match', { session: session('allocating') }), state('in_match', { session: session('ready') }),
  ], { 'match.queue.join': () => json({ version: '1', mode: 'ranked_5v5', region: 'eu', enqueuedAtMs: '1766650000000', players: 1 }) });
  try {
    assert.deepEqual(await rig.match.queueJoin('ranked_5v5', ['eu']), { mode: 'ranked_5v5', region: 'eu', enqueuedAtMs: 1766650000000n, players: 1 });
    assert.equal(rig.match.polling, true);
    await rig.clock.advance(1_999);
    assert.equal(rig.sent(STATE).length, 0, 'the answer to the join was fresh');
    await rig.clock.advance(1);
    assert.equal(rig.sent(STATE).length, 1);
    await rig.clock.advance(10_000);
    assert.equal(rig.sent(STATE).length, 6);
    assert.deepEqual(rig.events.map(({ type }) => type), ['state_changed', 'state_changed', 'match_found', 'state_changed', 'state_changed', 'match_ready']);
    assert.equal(rig.events[0].previous, null);
    assert.equal(rig.events[0].current.queue.waitMs, 1500n);
    assert.equal(rig.events[2].current.session.acceptDeadlineMs, 1766650020000n);
    assert.equal(rig.match.polling, false);
    await rig.clock.advance(60_000);
    assert.equal(rig.sent(STATE).length, 6);
    assert.equal(rig.match.snapshot.session.state, 'ready');
  } finally { await rig.close(); }
});

test('a declined match stops the queue', async () => {
  const rig = await client([state('accepting', { session: session('accepting') }), state('idle', { penaltyUntilMs: '1766650300000' })]);
  try {
    rig.match.startPolling();
    await rig.clock.advance(4_000);
    assert.deepEqual(rig.events.map(({ type }) => type), ['state_changed', 'match_found', 'state_changed', 'queue_stopped']);
    assert.equal(rig.events.at(-1).current.penaltyUntilMs, 1766650300000n);
    assert.equal(rig.match.polling, false);
  } finally { await rig.close(); }
});

test('a party enters a room: the room id is a change of its own', async () => {
  const rig = await client([state('in_party', { party }), state('in_room', { party, roomId: roomId.toUpperCase() }), state('in_party', { party, roomId })],
    { 'match.party.create': () => json({ version: '1', party }) });
  try {
    assert.deepEqual(await rig.match.partyCreate(), { ...party });
    await rig.clock.advance(4_000);
    assert.deepEqual(rig.events.map(({ type, current }) => [type, current.state, current.roomId]), [
      ['state_changed', 'in_party', null], ['state_changed', 'in_room', roomId], ['state_changed', 'in_party', null],
    ]);
    assert.equal(rig.match.snapshot.party.code, 'K7MPQ2');
  } finally { await rig.close(); }
});

test('a look that fails is reported and the polling goes on; a signed-out player ends it', async () => {
  const rig = await client([() => refusal(null, 500, 'internal'), state('queued', { queue })]);
  try {
    rig.match.startPolling();
    await rig.clock.advance(300);
    // The first attempt failed and its repeat worked: nobody has to know.
    assert.deepEqual(rig.events.map(({ type }) => type), ['state_changed']);
  } finally { await rig.close(); }

  const broken = await client([() => refusal(null, 503, 'unavailable')]);
  try {
    broken.match.startPolling();
    await broken.clock.advance(700);
    assert.equal(broken.sent(STATE).length, 3, 'one look is three attempts at most');
    assert.deepEqual(broken.events.map(({ type, error }) => [type, error.status, error.attempts]), [['poll_failed', 503, 3]]);
    assert.equal(broken.match.polling, true);
    await broken.player.session.logout().catch(() => undefined);
    broken.events.length = 0;
    await broken.clock.advance(5_000);
    assert.deepEqual(broken.events.map(({ type, error }) => [type, error.kind, error.reason]), [['poll_failed', ErrorKind.Auth, 'not_signed_in']]);
    assert.equal(broken.match.polling, false);
  } finally { await broken.close(); }
});

test('a look that takes long is not overtaken by the next one', async () => {
  let answer;
  const rig = await client([() => new Promise((resolve) => { answer = () => resolve(json(state('queued', { queue }))); }), state('queued', { queue })]);
  try {
    rig.match.startPolling();
    await rig.clock.advance(7_000);
    assert.equal(rig.sent(STATE).length, 1);
    answer();
    await rig.clock.advance(0);
    assert.equal(rig.sent(STATE).length, 2, 'the next one was due already');
  } finally { await rig.close(); }
});

test('values and fields of a newer server do not break the client', async () => {
  const rig = await client([
    state('spectating', { weather: { rain: true }, session: session('paused', { spectators: 5 }) }),
    { state: 'queued' },
  ]);
  try {
    const first = await rig.match.poll();
    assert.deepEqual([first.state, first.session.state], ['unknown', 'unknown']);
    const second = await rig.match.poll();
    assert.deepEqual([second.state, second.penaltyUntilMs, second.session], ['queued', 0n, null]);
  } finally { await rig.close(); }
});

test('64-bit integers stay exact, and a text that is none is an error', async () => {
  const rig = await client([state('idle', { banUntilMs: '9223372036854775807' }), state('idle', { banUntilMs: '9223372036854775808' }), state('idle', { banUntilMs: 'soon' })]);
  try {
    assert.equal((await rig.match.poll()).banUntilMs, 9223372036854775807n);
    for (let index = 0; index < 2; index++) {
      const error = await rejection(rig.match.poll());
      assert.deepEqual([error.kind, error.reason], [ErrorKind.Contract, 'bad_int64']);
    }
  } finally { await rig.close(); }
});

test('the ticket, the current match, history, rating and ladder are typed', async () => {
  const rig = await client([], {
    'match.session.ticket.get': (_request, count) => json(count === 1
      ? { ticket: 'opmt1.a.b', endpoint: { enet: 'play.example.com:7777', wss: 'wss://play.example.com/m' }, expiresAtMs: '1766650060000' }
      : { endpoint: { enet: 'x' }, expiresAtMs: '1' }),
    'match.session.current.get': (_request, count) => json(count === 1
      ? { serverNowMs: '1', session: { ...session('ready'), team: 1, slot: 3, connectDeadlineMs: '9', roster: [{ playerId: host, displayName: 'Host', team: 0, slot: 0, connected: true }], server: { enet: 'a:1' } } }
      : { serverNowMs: '1' }),
    'match.history.list': () => json({
      items: [{
        sessionId: matchId, mode: 'm', map: 'harbour', season: 's1', endedAtMs: '5', durationMs: '600000', team: 1, outcome: 'team1_win', result: 'win',
        stats: { kills: 3, deaths: 1, assists: 2, score: 9 }, teams: [{ team: 0, score: 1 }, { team: 1, score: 2 }], rated: true, ratingBefore: '1500', ratingDelta: '-12', ratingAfter: '1488',
        reward: { currency: 'gold', amountMinor: '9007199254740993', xp: '10', wallet: 'granted', xpStatus: 'later' },
      }],
      nextBefore: '4', serverNowMs: '6',
    }),
    'match.rating.get': () => json({ mode: 'm', season: 's1', rated: true, rating: '1500', matches: '4', wins: '3', draws: '0', losses: '1' }),
    'match.ladder.list': () => json({ mode: 'm', season: 's1', rated: true, entries: [{ rank: 1, playerId: host, displayName: 'Host', rating: '1700', matches: '9', wins: '8' }], serverNowMs: '6' }),
  });
  try {
    assert.deepEqual(await rig.match.ticketGet(matchId), { ticket: 'opmt1.a.b', endpoint: { enet: 'play.example.com:7777', wss: 'wss://play.example.com/m' }, expiresAtMs: 1766650060000n });
    assert.equal((await rejection(rig.match.ticketGet(matchId))).reason, 'no_ticket');
    const current = await rig.match.sessionCurrent();
    assert.deepEqual([current.team, current.slot, current.connectDeadlineMs, current.startedAtMs, current.server, current.roster[0].connected], [1, 3, 9n, null, { enet: 'a:1', wss: null }, true]);
    assert.equal(await rig.match.sessionCurrent(), null);
    const history = await rig.match.historyList(10n);
    assert.equal(rig.sent('match.history.list')[0].body.before, '10');
    assert.equal(history.nextBefore, 4n);
    assert.deepEqual([history.items[0].ratingDelta, history.items[0].reward.amountMinor, history.items[0].reward.xpStatus], [-12n, 9007199254740993n, 'unknown']);
    assert.equal((await rig.match.ratingGet('m')).wins, 3n);
    assert.deepEqual((await rig.match.ladderList('m')).entries[0], { rank: 1, playerId: host, displayName: 'Host', rating: 1700n, matches: 9n, wins: 8n });
  } finally { await rig.close(); }
});

test('a command is repeated with the same key, and an answer that never came is an unknown outcome', async () => {
  const lost = () => { throw new TypeError('connection reset'); };
  const rig = await client([], {
    'match.session.accept': (_request, count) => count === 1 ? refusal(null, 503, 'unavailable') : json({ version: '1', state: 'accepting', acceptedCount: 4, playerCount: 10 }),
    'match.session.decline': lost,
    'match.party.leave': () => refusal('not_in_party'),
    'match.queue.leave': (_request, count) => count < 3 ? refusal(null, 409, 'idempotency_in_flight') : json({ version: '1', state: 'idle' }),
  });
  const run = async (promise) => { const settled = promise.then((value) => ({ value }), (error) => ({ error })); await rig.clock.advance(3_000); return settled; };
  const keys = (message) => rig.sent(message).map((request) => request.headers.get('idempotency-key'));
  try {
    assert.deepEqual((await run(rig.match.accept(matchId))).value, { state: 'accepting', acceptedCount: 4, playerCount: 10 });
    assert.equal(keys('match.session.accept').length, 2);
    assert.equal(new Set(keys('match.session.accept')).size, 1);

    const { error } = await run(rig.match.decline(matchId));
    assert.deepEqual([error.kind, error.attempts, error.operation, error.reference], [ErrorKind.UnknownOutcome, 3, 'decline', keys('match.session.decline')[0]]);
    assert.equal(new Set(keys('match.session.decline')).size, 1);

    const refused = (await run(rig.match.partyLeave())).error;
    assert.deepEqual([refused.status, refused.reason, refused.attempts], [422, 'not_in_party', 1]);
    assert.equal((await run(rig.match.queueLeave())).error, undefined);
    assert.equal(new Set(keys('match.queue.leave')).size, 1);
  } finally { await rig.close(); }
});

test('a call can be cancelled, also while it waits for its repeat', async () => {
  const rig = await client([], { 'match.party.leave': () => refusal(null, 503, 'unavailable') });
  try {
    const controller = new AbortController();
    const leaving = rejection(rig.match.partyLeave({ signal: controller.signal }));
    await rig.clock.advance(100);
    controller.abort();
    assert.equal((await leaving).kind, ErrorKind.Cancelled);
    assert.equal(rig.sent('match.party.leave').length, 1);
    assert.equal(rig.clock.pending, 0);
  } finally { await rig.close(); }
});

test('after a new sign-in the calls go on with the new session', async () => {
  const rig = await client([state('queued', { queue }), state('queued', { queue })]);
  try {
    await rig.match.poll();
    await rig.player.session.refresh().catch(() => undefined);
    await rig.player.session.signInGuest();
    await rig.match.poll();
    assert.equal(rig.sent(STATE).length, 2);
  } finally { await rig.close(); }
});

test('a disposed client makes no call and reports nothing', async () => {
  const rig = await client([state('queued', { queue })]);
  try {
    rig.match.startPolling();
    rig.match.dispose();
    await rig.clock.advance(5_000);
    assert.deepEqual([rig.sent(STATE).length, rig.events.length, rig.clock.pending], [0, 0, 0]);
    assert.equal((await rejection(rig.match.partyLeave())).kind, ErrorKind.Disposed);
  } finally { await rig.close(); }
});

test('a wrong option is refused', async () => {
  const rig = await signedIn();
  try {
    for (const options of [{}, { player: {} }, { player: rig.player, pollIntervalMs: 10 }]) {
      assert.throws(() => createMatchClient(options), (error) => error.kind === ErrorKind.Configuration);
    }
  } finally { await rig.player.dispose(); }
});
