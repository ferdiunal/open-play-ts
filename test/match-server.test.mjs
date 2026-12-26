import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { createMatchServer, ErrorKind, matchServerConfigFromEnvironment, SDK_VERSION, SERVER_CANCEL_REASONS } from '../dist/server.js';
import { FakeClock, path, record, refusal, rejection, settle, uuid } from './support/match-rig.mjs';
import { json } from './token-mode-helpers.mjs';

const { context, cases } = JSON.parse(readFileSync(new URL('../contract/match-ticket.json', import.meta.url), 'utf8'));
const SERVER_KEY = 'crx_live_scoped_SECRETKEYVALUE';
const [valid, second] = cases;
const player = valid.expect.player_id;
const sessionId = context.session_id;
const config = {
  baseUrl: 'https://game.example.com/api', environmentId: context.environment_id, serverKey: SERVER_KEY, serverId: context.server_id, region: 'eu', build: '1.2.3',
  endpoints: { enet: '198.51.100.7:27015' },
};
const assignment = (extra = {}) => ({
  assignment: {
    sessionId, mode: 'ranked_5v5', map: 'dust', matchSecret: context.match_secret_hex, roster: [{ playerId: player, team: 0, slot: 1 }],
    deadlines: { readyDeadlineMs: '1793700990000', connectWindowMs: '120000', maxDurationMs: '2700000' }, ...extra,
  },
});
const stats = { kills: 1, deaths: 0, assists: 0, score: 5 };
const result = { outcome: 'team0_win', durationMs: 600_000, teams: [{ team: 0, score: 1 }, { team: 1, score: 0 }], players: [{ playerId: player, team: 0, stats }] };

/** A match server over a fake API; `answers` maps a message to `(request, count) => Response`. */
function serve(answers = {}, options = {}) {
  const clock = new FakeClock();
  const requests = [];
  const counts = {};
  const fetch = async (url, init) => {
    const message = Object.keys({ ...answers, 'match.server.register': 0, 'match.server.heartbeat': 0 }).find((name) => new URL(url).pathname === `/api${path(name)}`);
    const request = { message, url, headers: init.headers, body: JSON.parse(init.body), init };
    requests.push(request);
    return (answers[message] ?? (() => json({ version: '1' })))(request, counts[message] = (counts[message] ?? 0) + 1);
  };
  const server = createMatchServer({ config, fetch, clock, nowMs: () => Number(context.now_ms), ...options });
  return { clock, requests, server, events: record(server), sent: (message) => requests.filter((request) => request.message === message) };
}
const HEARTBEAT = 'match.server.heartbeat';
const beats = (...answers) => (_request, count) => { const answer = answers[Math.min(count, answers.length) - 1]; return typeof answer === 'function' ? answer() : json(answer); };
/** A server that already holds the match. */
async function assigned(answers = {}, options = {}) {
  const rig = serve({ [HEARTBEAT]: beats(assignment(), {}), ...answers }, options);
  await rig.server.heartbeatNow();
  assert.equal(rig.server.assignment.sessionId, sessionId);
  rig.events.length = 0;
  rig.requests.length = 0;
  return rig;
}

test('the server registers itself with its key and beats every 5 seconds', async () => {
  const rig = serve();
  try {
    await rig.server.register();
    const [request] = rig.requests;
    assert.deepEqual(request.body, { serverId: config.serverId, region: 'eu', build: '1.2.3', capacity: 10, endpoints: { enet: '198.51.100.7:27015' } });
    assert.equal(request.headers.get('authorization'), `Bearer ${SERVER_KEY}`);
    assert.equal(request.headers.get('x-crx-env'), config.environmentId);
    assert.equal(request.headers.get('user-agent'), `OpenPlay-TypeScript/${SDK_VERSION}`);
    assert.ok(request.headers.get('idempotency-key'));
    assert.deepEqual([request.init.redirect, request.init.credentials], ['error', 'omit']);
    assert.equal(rig.server.registered, true);
    await rig.clock.advance(4_999);
    assert.equal(rig.sent(HEARTBEAT).length, 0);
    rig.server.setPlayers(4);
    rig.server.noteTickOverrun(2);
    rig.server.noteTickOverrun();
    await rig.clock.advance(1);
    assert.deepEqual(rig.sent(HEARTBEAT)[0].body, { serverId: config.serverId, state: 'idle', players: 4, tickOverruns: '3' });
    await rig.clock.advance(10_000);
    assert.equal(rig.sent(HEARTBEAT).length, 3);
    await rig.server.deregister();
    assert.equal(rig.server.registered, false);
    await rig.clock.advance(20_000);
    assert.equal(rig.sent(HEARTBEAT).length, 3);
  } finally { rig.server.dispose(); }
});

test('a server that is not accepted is not registered', async () => {
  const rig = serve({ 'match.server.register': () => refusal(null, 403, 'forbidden') });
  try {
    const error = await rejection(rig.server.register());
    assert.deepEqual([error.kind, error.status, error.attempts, rig.server.registered], [ErrorKind.Auth, 403, 1, false]);
    await rig.clock.advance(20_000);
    assert.equal(rig.sent(HEARTBEAT).length, 0);
  } finally { rig.server.dispose(); }
});

test('a heartbeat is not repeated and never overlaps', async () => {
  let answer;
  const rig = serve({ [HEARTBEAT]: beats(() => refusal(null, 503, 'unavailable'), () => new Promise((resolve) => { answer = resolve; }), {}) }, { timeoutMs: 60_000 });
  try {
    await rig.server.register();
    await rig.clock.advance(9_000);
    assert.equal(rig.sent(HEARTBEAT).length, 1);
    assert.deepEqual(rig.events.map(({ type, error }) => [type, error.status]), [['heartbeat_failed', 503]]);
    await rig.clock.advance(15_000);
    assert.equal(rig.sent(HEARTBEAT).length, 2);
    answer(json({}));
    await rig.clock.advance(1);
    assert.equal(rig.sent(HEARTBEAT).length, 3);
  } finally { rig.server.dispose(); }
});

test('an assignment is announced once, without its secret', async () => {
  for (const matchSecret of [context.match_secret_hex, context.match_secret_base64url]) {
    const rig = serve({ [HEARTBEAT]: beats(assignment({ matchSecret, newField: 1 })) });
    try {
      await rig.server.heartbeatNow();
      await rig.server.heartbeatNow();
      assert.equal(rig.events.length, 1);
      const [{ type, assignment: given }] = rig.events;
      assert.equal(type, 'assignment_received');
      assert.deepEqual(given, {
        sessionId, mode: 'ranked_5v5', map: 'dust', roster: [{ playerId: player, team: 0, slot: 1 }],
        deadlines: { readyDeadlineMs: 1793700990000n, connectWindowMs: 120000n, maxDurationMs: 2700000n },
      });
      assert.equal(inspect(rig.server, { depth: 9, showHidden: true }).includes(matchSecret), false);
      assert.equal(rig.sent(HEARTBEAT)[1].body.sessionId, sessionId, 'the next beat names the match');
      assert.equal(rig.server.state, 'idle');
    } finally { rig.server.dispose(); }
  }
});

test('an assignment that cannot be used is reported and ignored', async () => {
  for (const wrong of [{ matchSecret: 'short' }, { matchSecret: undefined }, { sessionId: 'x' }, { deadlines: { readyDeadlineMs: 'soon' } }]) {
    const rig = serve({ [HEARTBEAT]: beats(assignment(wrong)) });
    try {
      const error = await rejection(rig.server.heartbeatNow());
      assert.equal(error.kind, ErrorKind.Contract);
      assert.deepEqual([rig.server.assignment, rig.events.map(({ type }) => type)], [null, ['heartbeat_failed']]);
    } finally { rig.server.dispose(); }
  }
});

test('a new match replaces the old one, and a match that is taken back ends', async () => {
  const next = uuid('a2');
  const rig = await assigned({ [HEARTBEAT]: beats(assignment(), { revokedSessionId: uuid('a9') }, assignment({ sessionId: next }), { revokedSessionId: next }) });
  try {
    await rig.server.heartbeatNow();
    assert.deepEqual([rig.events.length, rig.server.assignment.sessionId], [0, sessionId], 'another match was taken back');
    await rig.server.heartbeatNow();
    assert.equal(rig.server.assignment.sessionId, next);
    await rig.server.heartbeatNow();
    assert.deepEqual(rig.events.map(({ type }) => type), ['assignment_received', 'assignment_revoked']);
    assert.deepEqual([rig.events[1].sessionId, rig.server.assignment, rig.server.state], [next, null, 'idle']);
  } finally { rig.server.dispose(); }
});

test('a match that ended while a heartbeat was on its way does not come back', async () => {
  let answer;
  const rig = await assigned({ [HEARTBEAT]: beats(assignment(), () => new Promise((resolve) => { answer = resolve; }), assignment()) });
  try {
    const beat = rig.server.heartbeatNow();
    await settle();
    await rig.server.submitResults(result);
    answer(json(assignment()));
    await beat;
    assert.deepEqual([rig.server.assignment, rig.events.length], [null, 0]);
  } finally { rig.server.dispose(); }
});

test('players an operator took out are announced while the match goes on', async () => {
  const rig = await assigned({ [HEARTBEAT]: beats(assignment(), { removedPlayerIds: [player.toUpperCase(), 'x'] }, { removedPlayerIds: [] }) });
  try {
    await rig.server.heartbeatNow();
    await rig.server.heartbeatNow();
    assert.deepEqual(rig.events, [{ type: 'players_removed', playerIds: [player] }]);
    rig.server.clearAssignment();
    assert.equal(rig.server.assignment, null);
  } finally { rig.server.dispose(); }
});

test('a ticket is checked here first, then with Open Play, and works once', async () => {
  const consume = 'match.session.consume';
  const rig = await assigned({ [consume]: (_request, count) => count === 1 ? json({ playerId: player.toUpperCase(), team: 0, slot: 1, displayName: 'Ayşe' }) : refusal('wrong_state') });
  try {
    assert.deepEqual(await rig.server.consumeTicket(valid.ticket), { playerId: player, team: 0, slot: 1, displayName: 'Ayşe' });
    assert.deepEqual(rig.sent(consume)[0].body, { serverId: config.serverId, sessionId, ticket: valid.ticket });
    assert.equal((await rejection(rig.server.consumeTicket(valid.ticket))).reason, 'replayed');
    for (const { name, ticket, expect } of cases.filter(({ expect: { ok } }) => !ok)) assert.equal((await rejection(rig.server.consumeTicket(ticket))).reason, expect.failure, name);
    assert.equal(rig.sent(consume).length, 1);
    assert.equal((await rejection(rig.server.consumeTicket(second.ticket))).reason, 'wrong_state');
  } finally { rig.server.dispose(); }
  const other = await assigned({ [consume]: () => json({ playerId: uuid('c9'), team: 0, slot: 1, displayName: 'X' }) });
  try {
    const error = await rejection(other.server.consumeTicket(valid.ticket));
    assert.deepEqual([error.kind, error.reason, error.reference], [ErrorKind.Contract, 'player_mismatch', null]);
  } finally { other.server.dispose(); }
});

test('calls that need a match say that there is none', async () => {
  const rig = serve();
  try {
    const calls = [
      () => rig.server.ready(), () => rig.server.startMatch(), () => rig.server.cancelMatch(), () => rig.server.playerLeft(player), () => rig.server.submitResults(result),
      () => rig.server.consumeTicket(valid.ticket), () => rig.server.reportSignal({ playerId: player, signal: 'speed', scoreBp: 1 }),
    ];
    for (const call of calls) assert.equal((await rejection(call())).reason, 'no_assignment');
    assert.equal(rig.requests.length, 0);
  } finally { rig.server.dispose(); }
});

test('a match runs from ready to its result', async () => {
  const rig = await assigned({
    'match.server.ready': () => json({ state: 'connecting', connectDeadlineMs: '9223372036854775807' }), 'match.session.start': () => json({ state: 'live', startedAtMs: '5' }),
    'match.results.submit': (_request, count) => count === 1 ? refusal('wrong_state') : json({ version: '1' }),
  });
  try {
    assert.equal((await rig.server.ready()).connectDeadlineMs, 9223372036854775807n);
    assert.deepEqual(await rig.server.startMatch(), { state: 'live', startedAtMs: 5n });
    assert.equal(rig.server.state, 'busy');
    await rig.server.playerLeft(player);
    await rig.server.playerLeft(player, 'afk');
    assert.deepEqual(rig.requests.slice(-2).map(({ body }) => body.reason), ['disconnected', 'afk']);
    assert.equal((await rejection(rig.server.playerLeft(player, 'bored'))).reason, 'invalid_leave_reason');
    assert.equal((await rejection(rig.server.submitResults({ ...result, players: [] }))).reason, 'invalid_result');
    assert.equal((await rejection(rig.server.submitResults(result))).reason, 'wrong_state');
    assert.equal(rig.server.assignment.sessionId, sessionId, 'the result can be sent again');
    await rig.server.submitResults(result);
    assert.deepEqual(rig.sent('match.results.submit')[1].body, { serverId: config.serverId, sessionId, ...result, durationMs: '600000' });
    assert.deepEqual([rig.server.assignment, rig.server.state], [null, 'idle']);
    // A finished match can still be reported.
    await rejection(rig.server.reportSignal({ playerId: player, signal: 'speed', scoreBp: 1, sessionId }));
    assert.equal(rig.requests.at(-1).body.sessionId, sessionId);
  } finally { rig.server.dispose(); }
});

test('a match is given up with a reason a server may use', async () => {
  const rig = await assigned();
  try {
    assert.equal((await rejection(rig.server.cancelMatch('server_lost'))).reason, 'invalid_cancel_reason');
    assert.equal(rig.requests.length, 0);
    rig.server.setDraining();
    await rig.server.cancelMatch(SERVER_CANCEL_REASONS[1]);
    assert.deepEqual([rig.requests[0].body.reason, rig.server.state, rig.server.assignment], ['no_show', 'draining', null]);
  } finally { rig.server.dispose(); }
});

test('a suspicion is checked before it is sent', async () => {
  const signal = { playerId: player, signal: 'aim_snap', scoreBp: 7_500, evidence: { snap: 3 } };
  const rig = await assigned({ 'match.report.signal': () => json({ reportId: uuid('e1'), outcome: 'merged', count: 2 }) });
  try {
    assert.deepEqual(await rig.server.reportSignal(signal), { reportId: uuid('e1'), outcome: 'merged', count: 2 });
    assert.deepEqual(rig.requests[0].body, { serverId: config.serverId, sessionId, playerId: player, signal: 'aim_snap', scoreBp: 7_500, evidence: '{"snap":3}' });
    rig.requests.length = 0;
    for (const [wrong, reason] of [
      [{ playerId: 'x' }, 'invalid_signal'], [{ signal: 'cheat' }, 'invalid_signal'], [{ scoreBp: 10_001 }, 'invalid_signal'], [{ scoreBp: 0.5 }, 'invalid_signal'],
      [{ sessionId: 'x' }, 'invalid_session_id'], [{ evidence: { text: 'ç'.repeat(1_100) } }, 'evidence_too_large'], [{ evidence: { value: () => 1 } }, 'invalid_evidence'],
    ]) assert.equal((await rejection(rig.server.reportSignal({ ...signal, ...wrong }))).reason, reason);
    assert.equal(rig.requests.length, 0);
  } finally { rig.server.dispose(); }
});

test('a request that takes too long is repeated with the same key and ends as an unknown outcome', async () => {
  const rig = await assigned({ 'match.server.ready': () => new Promise(() => undefined) }, { timeoutMs: 1_000 });
  try {
    const failing = rejection(rig.server.ready());
    await rig.clock.advance(5_000);
    const error = await failing;
    assert.deepEqual([error.kind, error.attempts], [ErrorKind.UnknownOutcome, 3]);
    assert.equal(new Set(rig.requests.map(({ headers }) => headers.get('idempotency-key'))).size, 1);
    const cancelled = new AbortController();
    const waiting = rejection(rig.server.ready({ signal: cancelled.signal }));
    await settle();
    cancelled.abort();
    assert.equal((await waiting).kind, ErrorKind.Cancelled);
  } finally { rig.server.dispose(); }
});

test('the server key shows up nowhere', async () => {
  const events = [];
  const leaky = () => json({ code: SERVER_KEY, message: SERVER_KEY, reason: `x ${SERVER_KEY}` }, 422);
  const rig = serve({ [HEARTBEAT]: leaky, 'match.server.register': () => { throw new Error(SERVER_KEY); } }, { diagnostics: (event) => events.push(event) });
  try {
    const failing = rejection(rig.server.register());
    await rig.clock.advance(5_000);
    const errors = [await failing, await rejection(rig.server.heartbeatNow())];
    assert.equal(errors[0].kind, ErrorKind.UnknownOutcome);
    for (const shown of [rig.server, errors[0], events, rig.events.map(({ type }) => type)]) {
      assert.equal(`${inspect(shown, { depth: 9, showHidden: true })}${JSON.stringify(shown)}${shown.stack ?? ''}`.includes(SERVER_KEY), false);
    }
    assert.deepEqual(events.map(({ kind, attempt }) => [kind, attempt]), [['request', 1], ['retry', 2], ['request', 2], ['retry', 3], ['request', 3], ['request', 1]]);
    assert.deepEqual([errors[1].status, errors[1].code, errors[1].reason], [422, null, null]);
  } finally { rig.server.dispose(); }
});

test('a disposed server beats no more', async () => {
  const rig = serve();
  await rig.server.register();
  rig.server.dispose();
  await rig.clock.advance(20_000);
  assert.deepEqual([rig.sent(HEARTBEAT).length, rig.clock.pending, rig.server.registered], [0, 0, false]);
  assert.equal((await rejection(rig.server.register())).kind, ErrorKind.Disposed);
});

// ─── The configuration ──────────────────────────────────────────────────────

const variables = {
  CRX_API_URL: 'https://studio.example.com/api', CRX_ENVIRONMENT_ID: '0192A3B4-0000-7000-8000-000000000001', CRX_SERVER_KEY: SERVER_KEY, CRX_REGION: 'eu', CRX_BUILD: '1.2.3',
  CRX_ENDPOINT_ENET: '198.51.100.7:27015', CRX_SERVER_ID: uuid('b9'),
};

test('the configuration comes from the environment and hides its key', () => {
  const read = matchServerConfigFromEnvironment({ env: { ...variables, CRX_ENDPOINT_WSS: 'wss://eu.example.com/ws', CRX_CAPACITY: '12' } });
  assert.deepEqual({ ...read }, {
    baseUrl: 'https://studio.example.com/api', environmentId: '0192a3b4-0000-7000-8000-000000000001', serverKey: SERVER_KEY, region: 'eu', build: '1.2.3', serverId: uuid('b9'), capacity: 12,
    endpoints: { enet: '198.51.100.7:27015', wss: 'wss://eu.example.com/ws' },
  });
  assert.equal(`${inspect(read)}${JSON.stringify(read)}`.includes(SERVER_KEY), false);
  createMatchServer({ config: read, fetch: async () => json({}) }).dispose();
});

test('wrong settings are named and never shown', () => {
  const named = (env) => { try { matchServerConfigFromEnvironment({ env }); } catch (error) { assert.equal(error.kind, ErrorKind.Configuration); return error.reason; } return null; };
  assert.equal(named({ CRX_SERVER_ID: uuid('b9') }), 'CRX_API_URL:CRX_ENVIRONMENT_ID:CRX_SERVER_KEY:CRX_REGION:CRX_BUILD:CRX_ENDPOINT_ENET');
  for (const [name, value] of [
    ['CRX_API_URL', 'http://game.example.com'], ['CRX_REGION', 'EU'], ['CRX_BUILD', 'a b'], ['CRX_BUILD', 'x'.repeat(41)], ['CRX_CAPACITY', '0'], ['CRX_CAPACITY', '129'], ['CRX_CAPACITY', '1e1'],
    ['CRX_ENDPOINT_ENET', 'x'.repeat(257)], ['CRX_ENDPOINT_WSS', 'x'.repeat(201)], ['CRX_SERVER_ID', 'x'], ['CRX_SERVER_KEY', 'two words'],
  ]) assert.equal(named({ ...variables, [name]: value }), name, `${name}=${value}`);
  for (const wrong of [{ capacity: 0 }, { capacity: 129 }, { region: 'EU' }, { endpoints: {} }, { baseUrl: 'http://game.example.com' }]) {
    assert.throws(() => createMatchServer({ config: { ...config, ...wrong } }), (error) => error.kind === ErrorKind.Configuration && error.reason === Object.keys(wrong)[0]);
  }
});

test('the server id is made once and kept', () => {
  const directory = mkdtempSync(join(tmpdir(), 'open-play-'));
  try {
    const { CRX_SERVER_ID: _given, ...env } = variables;
    const serverIdPath = join(directory, 'kept', 'server_id');
    const first = matchServerConfigFromEnvironment({ env, serverIdPath });
    assert.ok(existsSync(serverIdPath));
    assert.equal(matchServerConfigFromEnvironment({ env, serverIdPath }).serverId, first.serverId);
    assert.equal(readFileSync(serverIdPath, 'utf8'), first.serverId);
  } finally { rmSync(directory, { recursive: true }); }
});
