// What the diagnostics listener hears and must never hear, the name the SDK gives itself, and the player's own name and profile.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPlayerClient, DIAGNOSTIC_KINDS, SDK_VERSION } from '../dist/player.js';
import { ErrorKind } from '../dist/error.js';
import { createMatchClient, createRelayRoom, createRoomClient } from '../dist/multiplayer.js';
import { CrxClient } from '../dist/index.js';
import { operationLabel } from '../dist/diagnostics.js';
import { FakeRelayServer, guest, guestScene, host, hostScene, joinAnswer, refusal, rejection, roomId, settle, signedIn, summary } from './support/match-rig.mjs';
import { baseUrl, createApi, env, envelope, json, sessionBody, withBrowser } from './token-mode-helpers.mjs';
import { fakeSessionStorage } from './fake-session-storage.mjs';

const RENAME = '/v1/auth/session/display-name';

test('an operation names the call and hides ids, secrets and the query', () => {
  for (const [method, path, label] of [
    ['POST', '/v1/plugins/match/commands/match.room.quick_join', 'POST /v1/plugins/match/commands/match.room.quick_join'],
    ['GET', '/v1/players/0192a3b4-0000-7000-8000-0000000000c1/items', 'GET /v1/players/{id}/items'],
    ['GET', '/v1/players/0192A3B4-0000-7000-8000-0000000000C1', 'GET /v1/players/{id}'],
    ['GET', '/v1/auth/oauth/claim/kP3xSecretClaim', 'GET /v1/auth/oauth/claim/{id}'],
    ['GET', `/v1/auth/oauth/claim/${'a'.repeat(43)}`, 'GET /v1/auth/oauth/claim/{id}'],
    ['GET', '/v1/parties/7k2mq9', 'GET /v1/parties/{id}'],
    ['GET', '/v1/things/a1b2c3d4e5f6a7b8c9', 'GET /v1/things/{id}'],
    ['GET', '/v1/reward-tables/daily', 'GET /v1/reward-tables/daily'],
    ['GET', '/v1/x?idempotency_key=secret&a=1', 'GET /v1/x'],
  ]) assert.equal(operationLabel(method, path), label);
});

test('calls, retries, deprecations and the connection are reported without anything secret', async () => {
  const events = [];
  const deprecated = { deprecation: '@1793700930' };
  const server = new FakeRelayServer(guest);
  const rig = await signedIn({
    playerId: guest, diagnostics: (event) => { events.push(event); throw new Error('a listener that fails'); }, realtime: { webSocket: server.factory },
    messages: {
      'match.room.get': (_request, count) => count === 1 ? refusal(null, 503, 'unavailable') : json({ room: summary(), hostSceneId: hostScene, guestSceneId: guestScene, seats: [] }, 200, deprecated),
      'match.room.join': () => json(joinAnswer(), 200, deprecated),
      'match.party.leave': () => refusal('not_in_party', 422, `x-${roomId}`),
    },
  });
  const rooms = createRoomClient({ player: rig.player, clock: rig.clock });
  const match = createMatchClient({ player: rig.player, clock: rig.clock });
  const relay = createRelayRoom({ player: rig.player, clock: rig.clock });
  const of = (kind) => events.filter((event) => event.kind === kind);
  try {
    assert.deepEqual(of('request').map(({ operation }) => operation), ['POST /v1/auth/sign-in/guest', 'GET /v1/auth/session']);
    events.length = 0;
    const getting = rooms.get(roomId);
    await rig.clock.advance(200);
    await getting;
    await rooms.get(roomId);
    const operation = 'POST /v1/plugins/match/queries/match.room.get.input';
    assert.deepEqual(of('request').map(({ durationMs, ...event }) => { assert.ok(Number.isInteger(durationMs)); return event; }), [
      { kind: 'request', operation, status: 503, attempt: 1, code: 'unavailable' }, { kind: 'request', operation, status: 200, attempt: 2, code: null }, { kind: 'request', operation, status: 200, attempt: 1, code: null },
    ]);
    assert.deepEqual(of('retry'), [{ kind: 'retry', operation, attempt: 2 }]);
    assert.deepEqual(of('deprecated'), [{ kind: 'deprecated', operation }], 'once, not for every call');
    await relay.join(await rooms.join(roomId, { password: 'open sesame' }));
    assert.equal(of('deprecated').length, 2, 'once for every operation');
    await rejection(match.partyLeave());

    relay.publishInput('a secret plan');
    server.publish(hostScene, host, { body: 'another secret plan' });
    await settle();
    assert.deepEqual(of('frame_sent').map(({ frame }) => frame), ['Authenticate', 'Join', 'Join', 'Input']);
    assert.deepEqual(of('frame_received').map(({ frame }) => frame).toSorted(), ['Ack', 'Joined', 'Joined', 'Ready', 'Snapshot']);
    assert.ok([...of('frame_sent'), ...of('frame_received')].every(({ bytes }) => bytes > 10));
    server.socket.close(4_100, `closed for ${guest}`);
    assert.deepEqual(of('realtime_closed'), [{ kind: 'realtime_closed', closeCode: 4_100, reason: 'closed for {id}' }]);
    const states = of('realtime_state');
    assert.equal(states[0].from, 'idle');
    assert.ok(states.every(({ from }, index) => index === 0 || from === states[index - 1].to), 'the states follow each other');

    assert.ok(events.every(({ kind }) => DIAGNOSTIC_KINDS.includes(kind)));
    const told = JSON.stringify(events);
    for (const secret of ['open sesame', 'secret plan', 'one-use-ticket', 's-1', 'r-1', env, guest, host, roomId, hostScene, guestScene, '?']) assert.equal(told.includes(secret), false, secret);
  } finally { rooms.dispose(); match.dispose(); relay.dispose(); await rig.player.dispose(); }
});

test('the client with an API key reports its calls as well', async () => {
  const events = [];
  const seen = [];
  const client = new CrxClient({
    baseUrl, apiKey: 'crx_a_secret_key', maxRetries: 1, diagnostics: (event) => events.push(event),
    fetch: async (_url, { headers }) => { seen.push(new Headers(headers).get('user-agent')); return json({ code: 'not_found' }, 404); },
  });
  await rejection(client.getRewardTable('daily'));
  await rejection(client.catalog.items.get('sword_of_dawn'));
  assert.deepEqual(events.map(({ durationMs: _time, ...event }) => event), ['GET /v1/reward-tables/daily', 'GET /v1/catalog/items/sword_of_dawn']
    .map((operation) => ({ kind: 'request', operation, status: 404, attempt: 1, code: 'not_found' })));
  assert.deepEqual(new Set(seen), new Set([`OpenPlay-TypeScript/${SDK_VERSION}`]));
});

test('a listener that is no function is refused', () => {
  assert.throws(() => createPlayerClient({ baseUrl, environmentId: env, diagnostics: 'yes' }), (error) => error.kind === ErrorKind.Configuration);
});

test('the SDK names itself outside a browser only', async () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(SDK_VERSION, version, 'the code and the package agree');
  const agents = async () => {
    const { api, player } = await signedIn();
    await player.dispose();
    return new Set(api.requests.map(({ headers }) => headers.get('user-agent')));
  };
  assert.deepEqual(await agents(), new Set([`OpenPlay-TypeScript/${version}`]));
  await withBrowser({}, async () => assert.deepEqual(await agents(), new Set([null])));
});

// ─── The player's name ──────────────────────────────────────────────────────

test('a player renames itself and gets the name as the server stored it', async () => {
  const states = [];
  const rig = await signedIn({ routes: { [RENAME]: (_request, count) => count === 1 ? json({ displayName: 'Ayşe' }) : count === 2 ? json({ code: 'bad_request', reason: 'name_not_allowed' }, 400) : json({}) } });
  try {
    rig.player.session.subscribe((state) => states.push(state.displayName));
    assert.deepEqual(await rig.player.session.rename({ displayName: ' Ayşe ' }), { displayName: 'Ayşe' });
    const [request] = rig.api.to(RENAME);
    assert.deepEqual([request.method, request.body, request.headers.get('authorization')], ['POST', { displayName: ' Ayşe ' }, 'Bearer s-1']);
    assert.equal(rig.player.session.state.displayName, 'Ayşe');
    assert.equal(states.at(-1), 'Ayşe');
    const refused = await rejection(rig.player.session.rename({ displayName: 'Somebody' }));
    assert.deepEqual([refused.status, refused.reason, rig.player.session.state.displayName], [400, 'name_not_allowed', 'Ayşe']);
    assert.equal((await rejection(rig.player.session.rename({ displayName: 'Somebody' }))).kind, ErrorKind.Contract);
  } finally { await rig.player.dispose(); }
});

test('a name that cannot be right never leaves the device, nor does one without a session', async () => {
  const rig = await signedIn({ routes: { '/v1/auth/logout': () => json({}) } });
  try {
    for (const name of ['', 'x'.repeat(257), 'a\nb', 5, null]) assert.equal((await rejection(rig.player.session.rename({ displayName: name }))).kind, ErrorKind.Contract, String(name));
    await rig.player.session.logout();
    assert.equal((await rejection(rig.player.session.rename({ displayName: 'Ayşe' }))).kind, ErrorKind.Auth);
    assert.equal(rig.api.to(RENAME).length, 0);
  } finally { await rig.player.dispose(); }
});

// ─── Two copies on one machine ──────────────────────────────────────────────

test('a profile keeps the identity of a second copy apart, and without one nothing moves', async () => {
  const storage = fakeSessionStorage();
  let signedInAs = 0;
  const open = async (options) => {
    const api = createApi({ '/v1/auth/sign-in/guest': () => json(envelope(++signedInAs)), '/v1/auth/session': () => json(sessionBody()) });
    const player = createPlayerClient({ baseUrl, environmentId: env, fetch: api.fetch, auth: { mode: 'token', storage }, ...options });
    await player.session.signInGuest();
    await player.dispose();
  };
  await open({});
  const [plain] = storage.map.keys();
  assert.equal(storage.map.size, 1);
  await open({ profile: 'second' });
  assert.deepEqual([...storage.map.keys()], [plain, `${plain}:second`]);
  assert.equal(plain.endsWith(env), true, 'the key of the players who are there already');
  for (const profile of ['', 'Second', 'a b', 'x'.repeat(33), 5]) {
    assert.throws(() => createPlayerClient({ baseUrl, environmentId: env, profile }), (error) => error.kind === ErrorKind.Configuration, String(profile));
  }
});
