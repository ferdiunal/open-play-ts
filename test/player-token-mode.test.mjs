import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { createPlayerClient } from '../dist/player.js';
import { createPluginBinding } from '../dist/plugin.js';
import { PlayerTokenVault, playerTokenStorageKey } from '../dist/player-tokens.js';
import { CrxError, ErrorKind } from '../dist/error.js';
import { fakeSessionStorage } from './fake-session-storage.mjs';
import { baseUrl, bearerOf, createApi, env, envelope, json, player, sessionBody, storedTokens, tokenStorage, withBrowser } from './token-mode-helpers.mjs';

// SPEC-0240: `auth: { mode: "token" }` — Bearer instead of cookies, no CSRF lane, token persistence, 401 -> refresh -> retry,
// logout with the refresh token in the body, `adoptCookieSession` and the memory fallback.

const KEY = playerTokenStorageKey('https://api.example.test/api', env);
const IDENTITIES = '/v1/auth/identities';

function tokenClient(api, storage, extra = {}) {
  return createPlayerClient({ baseUrl, environmentId: env, fetch: api.fetch, auth: { mode: 'token', storage }, ...extra });
}

const defaults = (extra = {}) => ({
  '/v1/auth/sign-in/guest': () => json(envelope(1)),
  '/v1/auth/session': () => json(sessionBody()),
  '/v1/auth/refresh': (_request, count) => json(envelope(count + 1)),
  '/v1/auth/logout': () => new Response(null, { status: 204 }),
  [IDENTITIES]: () => json({ player_id: player, identities: [] }),
  ...extra,
});

const rejection = async (promise) => { try { await promise; } catch (error) { return error; } assert.fail('expected a rejection'); };

test('token mode: every request omits credentials, carries Bearer once a session is stored and never touches CSRF', async () => {
  const api = createApi(defaults());
  const storage = tokenStorage();
  const client = tokenClient(api, storage);

  const signedIn = await client.session.signInGuest();
  assert.equal(signedIn.status, 'authenticated');
  assert.equal(signedIn.playerId, player);
  await client.session.listIdentities();

  assert.equal(api.to('/v1/auth/csrf').length, 0, 'the CSRF lane is never used');
  for (const request of api.requests) {
    assert.equal(request.credentials, 'omit', `${request.path} must not send cookies`);
    assert.equal(request.headers.get('x-csrf-token'), null, `${request.path} must not carry a CSRF token`);
    assert.equal(request.headers.get('x-crx-env'), env);
  }
  assert.equal(bearerOf(api.to('/v1/auth/sign-in/guest')[0]), null, 'no session yet, so no Authorization header');
  assert.equal(bearerOf(api.to('/v1/auth/session')[0]), 'Bearer s-1', 'the probe after sign-in carries the stored session token');
  assert.equal(bearerOf(api.to(IDENTITIES)[0]), 'Bearer s-1');
  assert.deepEqual(storedTokens(storage), { session_token: 's-1', refresh_token: 'r-1' });
  assert.deepEqual([...storage.map.keys()], [KEY], 'the key is bound to the API root and the environment id');
  await client.dispose();
});

test('token mode: restore() probes with Bearer; a stored session survives a new client', async () => {
  const api = createApi(defaults());
  const storage = tokenStorage({ key: KEY, session: 's-9', refresh: 'r-9' });
  const client = tokenClient(api, storage);

  const state = await client.session.restore();

  assert.equal(state.status, 'authenticated');
  assert.equal(bearerOf(api.to('/v1/auth/session')[0]), 'Bearer s-9');
  assert.equal(api.requests[0].credentials, 'omit');
  await client.dispose();
});

test('token mode: restore() without tokens is signedOut and sends no Authorization header', async () => {
  const api = createApi(defaults({ '/v1/auth/session': () => json({ code: 'unauthenticated' }, 401) }));
  const client = tokenClient(api, tokenStorage());

  assert.equal((await client.session.restore()).status, 'signedOut');
  assert.equal(bearerOf(api.requests[0]), null);
  assert.equal(api.to('/v1/auth/refresh').length, 0, 'nothing stored, nothing to refresh');
  await client.dispose();
});

test('token mode: tokens are kept from e-mail sign-in, sign-up and refresh envelopes, never exposed in state', async () => {
  const api = createApi(defaults({
    '/v1/auth/sign-in/email': () => json(envelope(2)),
    '/v1/auth/sign-up/email': () => json(envelope(3), 201),
  }));
  const storage = tokenStorage();
  const client = tokenClient(api, storage);

  const signedIn = await client.session.signInEmail({ email: 'pilot@example.test', password: 'correct horse' });
  assert.deepEqual(storedTokens(storage), { session_token: 's-2', refresh_token: 'r-2' });
  await client.session.signUpEmail({ email: 'new@example.test', password: 'correct horse', displayName: 'New' });
  assert.deepEqual(storedTokens(storage), { session_token: 's-3', refresh_token: 'r-3' });
  await client.session.refresh();
  assert.deepEqual(storedTokens(storage), { session_token: 's-2', refresh_token: 'r-2' }, 'the refresh envelope replaces the pair (fake server numbering)');

  assert.equal(api.to('/v1/auth/csrf').length, 0);
  const refreshRequest = api.to('/v1/auth/refresh')[0];
  assert.deepEqual(refreshRequest.body, { refresh_token: 'r-3' }, 'refresh sends the stored refresh token in the body');
  assert.equal(bearerOf(refreshRequest), null, 'the refresh call is anonymous');
  const exposed = JSON.stringify([signedIn, client.session.state], (_key, value) => typeof value === 'bigint' ? value.toString() : value) + inspect(client, { depth: 6 }) + inspect(client.session, { depth: 6 });
  for (const secret of ['s-1', 's-2', 's-3', 'r-1', 'r-2', 'r-3', 'a-1', 'a-2']) assert.ok(!exposed.includes(secret), `${secret} must not leak`);
  await client.dispose();
});

test('token mode: a 401 on a session call refreshes once and retries once with the new Bearer', async () => {
  const api = createApi(defaults({
    [IDENTITIES]: (request) => bearerOf(request) === 'Bearer s-2' ? json({ player_id: player, identities: [] }) : json({ code: 'unauthenticated' }, 401),
  }));
  const storage = tokenStorage({ key: KEY, session: 's-1', refresh: 'r-1' });
  const client = tokenClient(api, storage);

  const result = await client.session.listIdentities();

  assert.equal(result.playerId, player);
  assert.deepEqual(api.requests.map((request) => request.path), [IDENTITIES, '/v1/auth/refresh', IDENTITIES]);
  const refresh = api.to('/v1/auth/refresh')[0];
  assert.deepEqual(refresh.body, { refresh_token: 'r-1' });
  assert.equal(refresh.credentials, 'omit');
  assert.equal(refresh.headers.get('x-csrf-token'), null);
  assert.equal(bearerOf(api.to(IDENTITIES)[1]), 'Bearer s-2');
  assert.deepEqual(storedTokens(storage), { session_token: 's-2', refresh_token: 'r-2' });
  await client.dispose();
});

test('token mode: concurrent 401s share ONE refresh (a rotated refresh token is never presented twice)', async () => {
  const api = createApi(defaults({
    [IDENTITIES]: (request) => bearerOf(request) === 'Bearer s-2' ? json({ player_id: player, identities: [] }) : json({ code: 'unauthenticated' }, 401),
  }));
  const storage = tokenStorage({ key: KEY, session: 's-1', refresh: 'r-1' });
  const client = tokenClient(api, storage);

  const results = await Promise.all([client.session.listIdentities(), client.session.listIdentities(), client.session.listIdentities()]);

  assert.equal(results.length, 3);
  assert.equal(api.to('/v1/auth/refresh').length, 1);
  assert.equal(api.to(IDENTITIES).length, 6, 'three first attempts and three retries');
  await client.dispose();
});

test('token mode: a failed refresh clears the tokens and the original 401 is surfaced without a retry', async () => {
  const api = createApi(defaults({
    [IDENTITIES]: () => json({ code: 'unauthenticated' }, 401),
    '/v1/auth/refresh': () => json({ code: 'unauthenticated' }, 401),
  }));
  const storage = tokenStorage({ key: KEY, session: 's-1', refresh: 'r-1' });
  const client = tokenClient(api, storage);

  const error = await rejection(client.session.listIdentities());

  assert.ok(error instanceof CrxError);
  assert.equal(error.kind, ErrorKind.Auth);
  assert.equal(error.status, 401);
  assert.equal(api.to('/v1/auth/refresh').length, 1);
  assert.equal(api.to(IDENTITIES).length, 1, 'no retry after a failed refresh');
  assert.equal(storedTokens(storage), undefined, 'the dead tokens are deleted');
  await client.dispose();
});

test('token mode: a 401 that survives the refresh is surfaced and does not loop', async () => {
  const api = createApi(defaults({ [IDENTITIES]: () => json({ code: 'unauthenticated' }, 401) }));
  const storage = tokenStorage({ key: KEY, session: 's-1', refresh: 'r-1' });
  const client = tokenClient(api, storage);

  const error = await rejection(client.session.listIdentities());

  assert.equal(error.status, 401);
  assert.equal(api.to('/v1/auth/refresh').length, 1);
  assert.equal(api.to(IDENTITIES).length, 2, 'exactly one retry');
  assert.deepEqual(storedTokens(storage), { session_token: 's-2', refresh_token: 'r-2' }, 'the refresh itself worked, so its tokens stay');
  await client.dispose();
});

test('token mode: credential endpoints are never refreshed on 401', async () => {
  const api = createApi(defaults({ '/v1/auth/sign-in/email': () => json({ code: 'unauthenticated' }, 401) }));
  const storage = tokenStorage({ key: KEY, session: 's-1', refresh: 'r-1' });
  const client = tokenClient(api, storage);

  const error = await rejection(client.session.signInEmail({ email: 'pilot@example.test', password: 'wrong' }));

  assert.equal(error.status, 401);
  assert.equal(api.to('/v1/auth/refresh').length, 0);
  assert.deepEqual(storedTokens(storage), { session_token: 's-1', refresh_token: 'r-1' }, 'a wrong password does not log the stored session out');
  await client.dispose();
});

test('token mode: a 403 is the endpoint\'s own decision and is not re-sent (there is no CSRF token to renew)', async () => {
  const api = createApi(defaults({ '/v1/auth/change-password': () => json({ code: 'forbidden' }, 403) }));
  const client = tokenClient(api, tokenStorage());
  await client.session.signInGuest();

  await assert.rejects(client.session.changePassword({ currentPassword: 'old password', newPassword: 'new password 123' }), (error) => error instanceof CrxError);

  assert.equal(api.to('/v1/auth/change-password').length, 1);
  assert.equal(api.to('/v1/auth/csrf').length, 0);
  await client.dispose();
});

test('token mode: logout sends the refresh token in the body and clears the store', async () => {
  const api = createApi(defaults());
  const storage = tokenStorage();
  const client = tokenClient(api, storage);
  await client.session.signInGuest();

  const state = await client.session.logout();

  assert.equal(state.status, 'signedOut');
  const logout = api.to('/v1/auth/logout')[0];
  assert.deepEqual(logout.body, { refresh_token: 'r-1' });
  assert.equal(logout.credentials, 'omit');
  assert.equal(logout.headers.get('x-csrf-token'), null);
  assert.equal(storedTokens(storage), undefined);
  assert.equal(api.to('/v1/auth/csrf').length, 0);
  await client.dispose();
});

test('token mode: a lost logout response keeps the tokens (logoutUncertain, retry possible); a 401 logout clears them', async () => {
  let attempt = 0;
  const api = createApi(defaults({
    '/v1/auth/logout': () => { attempt += 1; if (attempt === 1) throw new TypeError('network down'); return json({ code: 'unauthenticated' }, 401); },
  }));
  const storage = tokenStorage();
  const client = tokenClient(api, storage);
  await client.session.signInGuest();

  const lost = await rejection(client.session.logout());
  assert.equal(lost.kind, ErrorKind.UnknownOutcome);
  assert.equal(client.session.state.status, 'logoutUncertain');
  assert.deepEqual(storedTokens(storage), { session_token: 's-1', refresh_token: 'r-1' });

  assert.equal((await client.session.logout()).status, 'signedOut');
  assert.equal(storedTokens(storage), undefined);
  await client.dispose();
});

test('token mode: public plugin reads stay anonymous (no Bearer, no cookies) even with a stored session', async () => {
  const api = createApi(defaults({ '/v1/arena/public-state': () => json({ value: '7' }) }));
  const storage = tokenStorage({ key: KEY, session: 's-1', refresh: 'r-1' });
  const client = tokenClient(api, storage);
  const hash = 'a'.repeat(64);
  const binding = createPluginBinding({
    pluginId: 'arena', version: 1, schemaSha256: hash, protocolVersion: 1, codecProfile: 'plugin-v1-decimal-int64',
    schemas: {
      Input: { type: 'object', properties: { x: { type: 'integer', format: 'uint32', minimum: 0, maximum: 4294967295 } }, required: ['x'], additionalProperties: false },
      State: { type: 'object', properties: { value: { type: 'integer', format: 'int64', minimum: '0', maximum: '9223372036854775807' } }, required: ['value'], additionalProperties: false },
    },
    modules: {},
    queries: {
      publicState: { name: 'publicState', kind: 'query', path: '/v1/arena/public-state', method: 'GET', requestSchema: 'Input', responseSchema: 'State', schemaVersion: 1, retry: 'read', journal: 'none', access: 'public', requestMessageType: 'arena.query.public-state.request', responseMessageType: 'arena.query.public-state.response', idempotencyRequired: false },
    },
  });

  const result = await client.publicPlugin(binding).queries.publicState({ x: 1 });

  assert.equal(result.value, 7n);
  const request = api.to('/v1/arena/public-state')[0];
  assert.equal(request.credentials, 'omit');
  assert.equal(bearerOf(request), null);
  await client.dispose();
});

test('token mode: the realtime ticket carries Bearer, omits credentials and never asks for a CSRF grant', async () => {
  const api = createApi(defaults({ '/v1/realtime/tickets': () => json({ ticket: 'one-use-ticket' }) }));
  const storage = tokenStorage({ key: KEY, session: 's-1', refresh: 'r-1' });
  const sockets = [];
  const client = tokenClient(api, storage, { realtime: { webSocket: (url) => { const socket = { url, readyState: 0, bufferedAmount: 0, send() {}, close() {} }; sockets.push(socket); return socket; } } });
  await client.session.restore();

  const connecting = client.realtime.connect();
  connecting.catch(() => undefined);
  for (let turn = 0; turn < 10 && sockets.length === 0; turn += 1) await new Promise((resolve) => setImmediate(resolve));

  const ticket = api.to('/v1/realtime/tickets')[0];
  assert.ok(ticket, 'a ticket was requested');
  assert.equal(ticket.credentials, 'omit');
  assert.equal(bearerOf(ticket), 'Bearer s-1');
  assert.equal(ticket.headers.get('x-csrf-token'), null);
  assert.equal(api.to('/v1/auth/csrf').length, 0);
  await client.dispose();
});

test('token mode: the realtime ticket renews an expired session once on 401', async () => {
  const api = createApi(defaults({
    '/v1/realtime/tickets': (request) => bearerOf(request) === 'Bearer s-2' ? json({ ticket: 'one-use-ticket' }) : json({ code: 'unauthenticated' }, 401),
  }));
  const storage = tokenStorage({ key: KEY, session: 's-1', refresh: 'r-1' });
  const sockets = [];
  const client = tokenClient(api, storage, { realtime: { webSocket: (url) => { const socket = { url, readyState: 0, bufferedAmount: 0, send() {}, close() {} }; sockets.push(socket); return socket; } } });
  await client.session.restore();

  client.realtime.connect().catch(() => undefined);
  for (let turn = 0; turn < 20 && sockets.length === 0; turn += 1) await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(api.requests.filter((request) => request.path !== '/v1/auth/session').map((request) => request.path), ['/v1/realtime/tickets', '/v1/auth/refresh', '/v1/realtime/tickets']);
  assert.equal(sockets.length, 1, 'the retried ticket opened the socket');
  await client.dispose();
});

test('cookie mode is unchanged: credentials include, a CSRF grant for mutations and no Authorization header', async () => {
  const api = createApi({
    ...defaults(),
    '/v1/auth/csrf': () => json({ token: 'csrf-1' }, 200, { 'x-csrf-token': 'csrf-1' }),
  });
  const client = createPlayerClient({ baseUrl, environmentId: env, fetch: api.fetch });

  await client.session.signInGuest();

  assert.equal(api.to('/v1/auth/csrf').length, 1);
  assert.equal(api.to('/v1/auth/sign-in/guest')[0].headers.get('x-csrf-token'), 'csrf-1');
  for (const request of api.requests) {
    assert.equal(request.credentials, 'include');
    assert.equal(bearerOf(request), null);
  }
  const explicit = createPlayerClient({ baseUrl, environmentId: env, fetch: api.fetch, auth: { mode: 'cookie' } });
  await explicit.dispose();
  await client.dispose();
});

test('an unknown auth mode and a broken storage object are configuration errors', () => {
  const api = createApi();
  assert.throws(() => createPlayerClient({ baseUrl, environmentId: env, fetch: api.fetch, auth: { mode: 'bearer' } }), (error) => error instanceof CrxError && error.kind === ErrorKind.Configuration);
  assert.throws(() => createPlayerClient({ baseUrl, environmentId: env, fetch: api.fetch, auth: { mode: 'token', storage: { getItem() { return null; } } } }), (error) => error instanceof CrxError && error.kind === ErrorKind.Configuration);
});

test('default storage is localStorage under a key bound to the root URL and the environment id', async () => {
  const local = fakeSessionStorage();
  const api = createApi(defaults());
  await withBrowser({ localStorage: local }, async () => {
    const client = createPlayerClient({ baseUrl, environmentId: env, fetch: api.fetch, auth: { mode: 'token' } });
    await client.session.signInGuest();
    await client.dispose();
  });

  assert.deepEqual([...local.map.keys()].filter((key) => key.startsWith('crx-player-tokens:')), [`crx-player-tokens:v1:https://api.example.test/api:${env}`]);
  assert.equal(playerTokenStorageKey('https://api.example.test/api', 'ABCDEF00-0000-0000-0000-000000000001'), 'crx-player-tokens:v1:https://api.example.test/api:abcdef00-0000-0000-0000-000000000001');
  assert.notEqual(playerTokenStorageKey('https://api.example.test/api', env), playerTokenStorageKey('https://other.example.test/api', env));
  assert.notEqual(playerTokenStorageKey('https://api.example.test/api', env), playerTokenStorageKey('https://api.example.test/api', '00000000-0000-0000-0000-0000000000ff'));

  // A second client on the same root and environment sees the session after a "reload".
  const reload = createApi(defaults());
  await withBrowser({ localStorage: local }, async () => {
    const client = createPlayerClient({ baseUrl, environmentId: env, fetch: reload.fetch, auth: { mode: 'token' } });
    assert.equal((await client.session.restore()).status, 'authenticated');
    assert.equal(bearerOf(reload.to('/v1/auth/session')[0]), 'Bearer s-1');
    await client.dispose();
  });
});

test('without a window the default storage is memory (SSR/Node never reads a process-wide localStorage)', async () => {
  const api = createApi(defaults());
  const hostile = fakeSessionStorage();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: hostile });
  try {
    const client = createPlayerClient({ baseUrl, environmentId: env, fetch: api.fetch, auth: { mode: 'token' } });
    await client.session.signInGuest();
    await client.session.listIdentities();
    assert.equal(hostile.calls.set, 0, 'a shared process-wide storage is never written');
    assert.equal(bearerOf(api.to(IDENTITIES)[0]), 'Bearer s-1', 'memory carried the session');
    await client.dispose();
  } finally { delete globalThis.localStorage; }
});

test('a storage that throws degrades to memory: the session keeps working', async () => {
  const api = createApi(defaults());
  const storage = fakeSessionStorage();
  storage.failures.set = true;
  storage.failures.get = true;
  const client = tokenClient(api, storage);

  await client.session.signInGuest();
  await client.session.listIdentities();

  assert.equal(bearerOf(api.to(IDENTITIES)[0]), 'Bearer s-1');
  assert.equal(storage.map.size, 0);
  await client.session.logout();
  assert.equal(api.to('/v1/auth/logout')[0].body.refresh_token, 'r-1');
  await client.dispose();
});

test('the vault ignores a corrupt record and never returns a token with unsafe characters', () => {
  const storage = fakeSessionStorage();
  const vault = new PlayerTokenVault(storage, 'k');
  storage.map.set('k', '{not json');
  assert.equal(vault.read(), undefined);
  storage.map.set('k', JSON.stringify({ session_token: 'has space', refresh_token: 'r' }));
  assert.equal(vault.read(), undefined);
  storage.map.set('k', JSON.stringify({ session_token: 's', refresh_token: 'r' }));
  assert.deepEqual(vault.read(), { sessionToken: 's', refreshToken: 'r' });
  vault.clear();
  assert.equal(vault.read(), undefined);
});

// ---- adoptCookieSession -------------------------------------------------------------------------------------------

const LEGACY = 'https://legacy.example.test/api';

function legacyApi(routes) {
  return createApi({ '/v1/auth/csrf': () => json({ token: 'legacy-csrf' }, 200, { 'x-csrf-token': 'legacy-csrf' }), ...routes });
}

test('adoptCookieSession: csrf grant then cookie refresh at the old root, tokens stored, true returned', async () => {
  const api = legacyApi({ '/v1/auth/refresh': () => json(envelope(7)) });
  const storage = tokenStorage();
  const client = tokenClient(api, storage);

  assert.equal(await client.session.adoptCookieSession(LEGACY), true);

  assert.deepEqual(api.requests.map((request) => `${request.method} ${request.host}${request.path}`), [
    'GET legacy.example.test/v1/auth/csrf',
    'POST legacy.example.test/v1/auth/refresh',
  ]);
  const [grant, refresh] = api.requests;
  assert.equal(grant.credentials, 'include');
  assert.equal(refresh.credentials, 'include');
  assert.equal(refresh.headers.get('x-csrf-token'), 'legacy-csrf');
  assert.equal(refresh.headers.get('x-crx-env'), env);
  assert.equal(refresh.body, undefined, 'the refresh has no body: the cookie carries the refresh token');
  assert.equal(refresh.headers.get('content-type'), null);
  assert.equal(bearerOf(refresh), null);
  assert.deepEqual(storedTokens(storage), { session_token: 's-7', refresh_token: 'r-7' });
  assert.equal(client.session.state.status, 'signedOut', 'adoption stores tokens only; restore() promotes the state');

  const next = createApi(defaults());
  const after = tokenClient(next, storage);
  assert.equal((await after.session.restore()).status, 'authenticated');
  assert.equal(bearerOf(next.to('/v1/auth/session')[0]), 'Bearer s-7');
  await after.dispose();
  await client.dispose();
});

test('adoptCookieSession: no session at the old root is false, throws nothing and keeps the stored tokens', async () => {
  for (const status of [401, 403]) {
    const api = legacyApi({ '/v1/auth/refresh': () => json({ code: 'forbidden' }, status) });
    const storage = tokenStorage({ key: KEY, session: 's-1', refresh: 'r-1' });
    const client = tokenClient(api, storage);
    assert.equal(await client.session.adoptCookieSession(LEGACY), false, `${status} means no session`);
    assert.deepEqual(storedTokens(storage), { session_token: 's-1', refresh_token: 'r-1' });
    await client.dispose();
  }
  const api = legacyApi({ '/v1/auth/csrf': () => json({ code: 'unauthenticated' }, 401) });
  const client = tokenClient(api, tokenStorage());
  assert.equal(await client.session.adoptCookieSession(LEGACY), false);
  assert.equal(api.to('/v1/auth/refresh').length, 0);
  await client.dispose();
});

test('adoptCookieSession: uncertain failures reject instead of pretending there is no session', async () => {
  const api = legacyApi({ '/v1/auth/refresh': () => json({ code: 'internal' }, 500) });
  const client = tokenClient(api, tokenStorage());
  const error = await rejection(client.session.adoptCookieSession(LEGACY));
  assert.ok(error instanceof CrxError);
  assert.equal(error.status, 500);

  const malformed = legacyApi({ '/v1/auth/refresh': () => json({ player: {} }) });
  const second = tokenClient(malformed, tokenStorage());
  assert.equal((await rejection(second.session.adoptCookieSession(LEGACY))).kind, ErrorKind.Contract);
  await client.dispose();
  await second.dispose();
});

test('adoptCookieSession validates the legacy root like baseUrl and only works in token mode', async () => {
  const api = legacyApi({});
  const client = tokenClient(api, tokenStorage());
  for (const bad of ['http://legacy.example.test/api', 'https://user:pass@legacy.example.test/api', 'https://legacy.example.test/api?x=1', 'https://legacy.example.test/api#frag', ' https://legacy.example.test/api', 'not a url', '']) {
    const error = await rejection(client.session.adoptCookieSession(bad));
    assert.ok(error instanceof CrxError && error.kind === ErrorKind.Configuration, `rejects ${JSON.stringify(bad)}`);
  }
  assert.equal(api.requests.length, 0, 'an invalid root never reaches the network');
  assert.equal(await client.session.adoptCookieSession('http://localhost:8080/api').catch(() => 'network'), 'network', 'loopback HTTP passes validation');

  const cookie = createPlayerClient({ baseUrl, environmentId: env, fetch: api.fetch });
  assert.equal((await rejection(cookie.session.adoptCookieSession(LEGACY))).kind, ErrorKind.Configuration);
  await cookie.dispose();
  await client.dispose();
});
