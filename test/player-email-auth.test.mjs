// CHG-0774: the player e-mail/password surface (sign-up, sign-in, guest upgrade, change password, password reset)
// over the single CSRF mutation lane. SPEC-0196 S3/S4 were cancelled by the user on 2026-10-30
// ("open-play de auth seçeneği olarak, email/password ve şifre sıfırlama, şifre değiştirme lojikleri de kullanılabilir
// kaldırılmaması lazım"), so the server routes stay and the SDK must serve them again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlayerClient, createPluginBinding, ACCOUNT_BANNED_CODE } from '../dist/player.js';
import { createBrowserAdapter } from '../dist/browser.js';
import { createMemoryGuestBootstrapStore } from '../dist/guest-bootstrap.js';
import { CrxError, ErrorKind } from '../dist/error.js';
import { fakeSessionStorage, withSessionStorage } from './fake-session-storage.mjs';

const env = '00000000-0000-0000-0000-000000000001';
const player = '00000000-0000-0000-0000-000000000002';
const session = '00000000-0000-0000-0000-000000000003';
const otherPlayer = '00000000-0000-0000-0000-000000000012';
const otherSession = '00000000-0000-0000-0000-000000000013';
const baseUrl = 'https://api.example.test';
const scope = { origin: baseUrl, environmentId: env };
const CURRENT = 'current-secret-1';
const NEXT = 'next-secret-22';
const RESET_TOKEN = 'ab'.repeat(32);
const SIGN_IN = '/v1/auth/sign-in/email';
const SIGN_UP = '/v1/auth/sign-up/email';
const UPGRADE = '/v1/auth/guest/upgrade/email';
const DELETE_ACCOUNT = '/v1/auth/account/delete';
const PASSWORD = '/v1/auth/change-password';
const FORGOT = '/v1/auth/forgot-password';
const RESET = '/v1/auth/reset-password';
const GUEST = '/v1/auth/sign-in/guest';
const SESSION = '/v1/auth/session';
const CSRF = '/v1/auth/csrf';
const REFRESH = '/v1/auth/refresh';

function jsonResponse(value, status = 200, headers = {}) {
  return new Response(value === null ? null : JSON.stringify(value), {
    status,
    headers: value === null ? headers : { 'content-type': 'application/json', ...headers },
  });
}

/** Open Play error bodies are text/plain; a rotated token proves the CSRF layer accepted the request. */
function textResponse(text, status, rotated) {
  return new Response(text, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', ...(rotated ? { 'x-csrf-token': rotated } : {}) },
  });
}

/** The real recovery endpoints answer `200` with no body and no content type. */
function emptyOk(rotated) {
  return new Response(null, { status: 200, headers: rotated ? { 'x-csrf-token': rotated } : {} });
}

const bigintSafe = (_key, value) => (typeof value === 'bigint' ? value.toString() : value);
const tick = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

async function until(predicate, label) {
  for (let index = 0; index < 50; index++) {
    if (predicate()) return;
    await tick();
  }
  assert.fail(`timed out waiting for ${label}`);
}

/**
 * Fake Open Play host: `/v1/auth/csrf` issues `grant-N`, `/v1/auth/session` returns `host.session`,
 * everything else goes to `routes[path]`. Every request is recorded.
 */
function fakeHost(routes = {}) {
  const host = {
    requests: [],
    grants: 0,
    session: { environment_id: env, player_id: player, session_id: session },
  };
  host.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    const entry = {
      path,
      url,
      search: parsed.search,
      method: options.method ?? 'GET',
      headers: options.headers,
      body: options.body,
      options,
    };
    host.requests.push(entry);
    const route = routes[path];
    if (route) return route(entry, host);
    if (path === CSRF) {
      const token = `grant-${++host.grants}`;
      return jsonResponse({ token }, 200, { 'x-csrf-token': token });
    }
    if (path === SESSION) return jsonResponse(host.session);
    throw new Error(`unexpected path: ${path}`);
  };
  host.count = (path) => host.requests.filter((entry) => entry.path === path).length;
  host.last = (path) => host.requests.filter((entry) => entry.path === path).at(-1);
  return host;
}

/** Script a route: each call consumes the next responder; the last one repeats. */
function sequence(...responders) {
  let index = 0;
  return (entry, host) => {
    const responder = responders[Math.min(index++, responders.length - 1)];
    return responder(entry, host);
  };
}

function newClient(host, extra = {}) {
  return createPlayerClient({ baseUrl, environmentId: env, fetch: host.fetch, ...extra });
}

async function signedIn(host, extra = {}) {
  const client = newClient(host, extra);
  const state = await client.session.restore();
  assert.equal(state.status, 'authenticated');
  return client;
}

function listen(client) {
  const states = [];
  client.session.subscribe((state) => states.push(state));
  return states;
}

async function rejection(promise) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof CrxError, `expected CrxError, got ${error}`);
    return error;
  }
  assert.fail('expected the operation to reject');
}

/** No error, listener payload, state or request outside the owning endpoint carries a secret. */
function assertNoLeak(host, client, secrets, ownPaths, errors = [], states = []) {
  const surfaces = [];
  for (const error of errors) surfaces.push(JSON.stringify(error), String(error), String(error.stack), error.message);
  for (const state of states) surfaces.push(JSON.stringify(state, bigintSafe));
  surfaces.push(JSON.stringify(client.session.state, bigintSafe));
  for (const entry of host.requests) {
    if (ownPaths.includes(entry.path)) continue;
    surfaces.push(entry.url, entry.body ?? '', JSON.stringify(entry.headers ? [...entry.headers.entries()] : []));
  }
  for (const surface of surfaces) {
    for (const secret of secrets) assert.equal(surface.includes(secret), false, `${secret} leaked`);
  }
}

const assertNoPasswordLeak = (host, client, errors = [], states = []) =>
  assertNoLeak(host, client, [CURRENT, NEXT], [PASSWORD], errors, states);

/** Route body that never answers and fails like `fetch` once its request signal aborts. */
function hangUntilAborted(entry) {
  return new Promise((_resolve, reject) => {
    entry.options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  });
}

/** Minimal browser WebSocket double; `closeCode` records the SDK's close call. */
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
    this.closeCode = code;
    this.closeReason = reason;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

const realtimeOptions = { webSocket: (url, protocols) => new FakeWebSocket(url, protocols), autoReconnect: false, heartbeatMs: 60_000 };

/** Connects the client's realtime socket through the fake ticket route and a `Ready` frame. */
async function connectRealtime(client) {
  FakeWebSocket.instances.length = 0;
  const connecting = client.realtime.connect();
  await until(() => FakeWebSocket.instances.length === 1, 'realtime socket');
  const socket = FakeWebSocket.instances[0];
  socket.open();
  assert.equal(socket.sent[0]?.type, 'Authenticate');
  socket.receive({
    type: 'Ready', protocolVersion: 1, connectionId: '00000000-0000-0000-0000-000000000004',
    playerId: player, sessionEpoch: '7', authorityGeneration: '3',
  });
  await connecting;
  return socket;
}

function neutralBinding() {
  return createPluginBinding({
    pluginId: 'example', version: 1, schemaSha256: 'c'.repeat(64), protocolVersion: 1, codecProfile: 'plugin-v1-decimal-int64',
    schemas: {
      Input: { type: 'object', properties: { value: { type: 'boolean' } }, required: ['value'], additionalProperties: false },
      Output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
    },
    queries: {
      profile: {
        name: 'profile', kind: 'query', path: '/v1/example/profile', method: 'GET', requestSchema: 'Input', responseSchema: 'Output',
        schemaVersion: 1, retry: 'read', journal: 'none', access: 'player',
        requestMessageType: 'example.query.profile.request', responseMessageType: 'example.query.profile.response', idempotencyRequired: false,
      },
    },
  });
}

// ─── deleteAccount (DESIGN §10.37) ─────────────────────────────────────────

test('D1 deleteAccount maps the wire body, ends every session and fences the old scope', async () => {
  const host = fakeHost({
    [DELETE_ACCOUNT]: () => jsonResponse(null, 204, { 'x-csrf-token': 'rotated-1' }),
    '/v1/example/profile': () => jsonResponse({ ok: true }),
  });
  const client = await signedIn(host);
  const plugin = client.plugin(neutralBinding());
  const generation = client.generation;
  const states = listen(client);

  const result = await client.session.deleteAccount({ confirm: 'delete_my_account' });

  assert.deepEqual(result, { status: 'signedOut' });
  assert.equal(client.session.state.status, 'signedOut');
  assert.deepEqual(states.map(({ status }) => status), ['signedOut']);
  assert.equal(client.generation, generation + 1n);
  const post = host.last(DELETE_ACCOUNT);
  assert.equal(post.method, 'POST');
  assert.equal(post.headers.get('x-csrf-token'), 'grant-1');
  assert.equal(post.options.credentials, 'include');
  assert.deepEqual(JSON.parse(post.body), { confirm: 'delete_my_account' });
  assert.equal(host.count(DELETE_ACCOUNT), 1);
  const fenced = await rejection(plugin.queries.profile({ value: true }));
  assert.equal(fenced.kind, ErrorKind.ScopeChanged);
  await client.dispose();
});

test('D2 a stale sign-in is recent_sign_in_required: sent once, session kept, nothing deleted', async () => {
  const host = fakeHost({
    [DELETE_ACCOUNT]: () => jsonResponse({ code: 'recent_sign_in_required' }, 403, { 'x-csrf-token': 'rotated-1' }),
  });
  const client = await signedIn(host);
  const before = client.session.state;
  const generation = client.generation;
  const states = listen(client);

  const error = await rejection(client.session.deleteAccount({ confirm: 'delete_my_account' }));

  assert.equal(error.kind, ErrorKind.Http);
  assert.equal(error.status, 403);
  assert.equal(error.code, 'recent_sign_in_required');
  assert.equal(error.reason, 'recent_sign_in_required');
  assert.equal(error.operation, 'delete_account');
  assert.equal(host.count(DELETE_ACCOUNT), 1, 'a stale sign-in is never retried');
  assert.strictEqual(client.session.state, before);
  assert.equal(client.generation, generation);
  assert.deepEqual(states, []);
  await client.dispose();
});

test('D3 a wrong confirm value is a Contract error before any request', async () => {
  const host = fakeHost({ [DELETE_ACCOUNT]: () => jsonResponse(null, 204, { 'x-csrf-token': 'rotated-1' }) });
  const client = await signedIn(host);
  for (const bad of [undefined, null, {}, { confirm: 'yes' }, { confirm: 'DELETE_MY_ACCOUNT' }, { confirm: true }]) {
    const error = await rejection(client.session.deleteAccount(bad));
    assert.equal(error.kind, ErrorKind.Contract, JSON.stringify(bad));
  }
  assert.equal(host.count(DELETE_ACCOUNT), 0);
  assert.equal(client.session.state.status, 'authenticated');
  await client.dispose();
});

test('D4 deleteAccount recovers from one CSRF rejection and then signs out', async () => {
  const host = fakeHost({
    [DELETE_ACCOUNT]: sequence(
      () => textResponse('permission denied', 403),
      (entry) => {
        assert.equal(entry.headers.get('x-csrf-token'), 'grant-2');
        return jsonResponse(null, 204, { 'x-csrf-token': 'rotated-1' });
      },
    ),
  });
  const client = await signedIn(host);

  const result = await client.session.deleteAccount({ confirm: 'delete_my_account' });

  assert.deepEqual(result, { status: 'signedOut' });
  assert.equal(host.count(DELETE_ACCOUNT), 2);
  assert.equal(host.count(CSRF), 2);
  await client.dispose();
});

test('D5 a 429 keeps the session; a 401 asks for sign-in again; a 5xx is an unknown outcome', async () => {
  const limited = fakeHost({ [DELETE_ACCOUNT]: () => textResponse('rate limited', 429, 'rotated-1') });
  const a = await signedIn(limited);
  const before = a.session.state;
  const rate = await rejection(a.session.deleteAccount({ confirm: 'delete_my_account' }));
  assert.equal(rate.kind, ErrorKind.Http);
  assert.equal(rate.status, 429);
  assert.equal(rate.operation, 'delete_account');
  assert.equal(limited.count(DELETE_ACCOUNT), 1);
  assert.strictEqual(a.session.state, before);
  await a.dispose();

  const expired = fakeHost({ [DELETE_ACCOUNT]: () => textResponse('unauthorized', 401) });
  const b = await signedIn(expired);
  const auth = await rejection(b.session.deleteAccount({ confirm: 'delete_my_account' }));
  assert.equal(auth.status, 401);
  assert.equal(b.session.state.status, 'reauthRequired');
  await b.dispose();

  const broken = fakeHost({ [DELETE_ACCOUNT]: () => textResponse('boom', 500) });
  const c = await signedIn(broken);
  const unknown = await rejection(c.session.deleteAccount({ confirm: 'delete_my_account' }));
  assert.equal(unknown.kind, ErrorKind.UnknownOutcome);
  assert.equal(unknown.operation, 'delete_account');
  assert.equal(c.session.state.status, 'reauthRequired');
  assert.equal(broken.count(DELETE_ACCOUNT), 1, 'no blind retry after an unknown outcome');
  await c.dispose();
});

// ─── Public surface ────────────────────────────────────────────────────────

test('the session facade serves the e-mail/password surface next to guest and OAuth, and still has no unlinkOAuth', async () => {
  const client = newClient(fakeHost());
  const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(client.session)).sort();
  assert.deepEqual(methods, [
    'adoptCookieSession', 'changePassword', 'completeGoogleOAuth', 'completeOAuth', 'constructor', 'deleteAccount', 'linkOAuth', 'linkWithPopup', 'listIdentities', 'logout', 'refresh', 'rename',
    'requestPasswordReset', 'resetPassword', 'restore', 'signInEmail', 'signInGuest', 'signInWithPopup', 'signUpEmail',
    'startGoogleOAuth', 'startIdentityTransfer', 'startOAuth', 'state', 'subscribe', 'upgradeGuest',
  ]);
  // The user decision of 2026-10-30 covers e-mail/password, password reset and password change, not magic link.
  for (const absent of ['unlinkOAuth', 'requestMagicLink', 'verifyMagicLink']) assert.equal(absent in client.session, false, absent);
  await client.dispose();
});

// ─── signInEmail / signUpEmail ─────────────────────────────────────────────

test('E1 signInEmail posts the credentials through the CSRF lane and promotes only the cookie session', async () => {
  const host = fakeHost({
    [SIGN_IN]: () => jsonResponse(
      { player: { id: player }, tokens: { session_token: 'session-secret', refresh_token: 'refresh-secret', access_token: 'jwt-secret' } },
      200,
      { 'x-csrf-token': 'rotated-1' },
    ),
  });
  const client = newClient(host);
  const states = listen(client);

  const result = await client.session.signInEmail({ email: 'Player@Example.test', password: CURRENT });

  assert.equal(result.status, 'authenticated');
  assert.equal(result.playerId, player);
  assert.equal(result.generation, 1n);
  assert.deepEqual(states.map(({ status }) => status), ['authenticating', 'authenticated']);
  const post = host.last(SIGN_IN);
  assert.equal(post.method, 'POST');
  assert.equal(post.options.credentials, 'include');
  assert.equal(post.headers.get('x-crx-env'), env);
  assert.equal(post.headers.get('x-csrf-token'), 'grant-1');
  assert.equal(post.headers.get('authorization'), null);
  assert.deepEqual(JSON.parse(post.body), { email: 'Player@Example.test', password: CURRENT });
  assert.equal(host.count(SIGN_IN), 1);
  assert.equal(host.count(SESSION), 1);
  assertNoLeak(host, client, [CURRENT, 'session-secret', 'refresh-secret', 'jwt-secret'], [SIGN_IN], [], states);
  await client.dispose();
});

test('E2 signUpEmail posts display_name too, accepts 201 and exposes the profile of the new session', async () => {
  const host = fakeHost({ [SIGN_UP]: () => jsonResponse({ player: { id: player }, is_new_player: true }, 201, { 'x-csrf-token': 'rotated-1' }) });
  host.session = { environment_id: env, player_id: player, session_id: session, is_guest: false, displayName: 'Ayla', email: 'ayla@example.test' };
  const client = newClient(host);

  const result = await client.session.signUpEmail({ email: 'ayla@example.test', password: CURRENT, displayName: 'Ayla' });

  assert.equal(result.status, 'authenticated');
  assert.equal(result.isGuest, false);
  assert.equal(result.displayName, 'Ayla');
  assert.equal(result.email, 'ayla@example.test');
  const post = host.last(SIGN_UP);
  assert.deepEqual(JSON.parse(post.body), { email: 'ayla@example.test', password: CURRENT, display_name: 'Ayla' });
  assert.equal(host.count(SIGN_UP), 1);
  await client.dispose();
});

test('E3 sign-in and sign-up reject out-of-bounds input locally, with no request and no state change', async () => {
  const host = fakeHost();
  const client = newClient(host);
  const states = listen(client);
  const bad = [
    undefined,
    null,
    {},
    { email: 'a@b', password: '' },
    { email: 'ab', password: CURRENT },
    { email: `${'a'.repeat(319)}@b`, password: CURRENT },
    { email: 'a\n@example.test', password: CURRENT },
    { email: 'a@example.test', password: 'x'.repeat(1025) },
    { email: 'a@example.test', password: 'p\u0000q' },
    { email: 'a@example.test', password: 7 },
    { email: 7, password: CURRENT },
  ];
  for (const input of bad) {
    const signIn = await rejection(client.session.signInEmail(input));
    assert.equal(signIn.kind, ErrorKind.Contract, JSON.stringify(input));
    assert.equal(signIn.status, null);
    const signUp = await rejection(client.session.signUpEmail({ ...input, displayName: 'Ayla' }));
    assert.equal(signUp.kind, ErrorKind.Contract, JSON.stringify(input));
  }
  for (const displayName of [undefined, '', 'x'.repeat(257), 'a\u007fb', 7]) {
    const error = await rejection(client.session.signUpEmail({ email: 'a@example.test', password: CURRENT, displayName }));
    assert.equal(error.kind, ErrorKind.Contract, String(displayName));
  }
  assert.equal(host.requests.length, 0);
  assert.equal(client.session.state.status, 'signedOut');
  assert.deepEqual(states, []);
  await client.dispose();
});

test('E3b the documented boundary values are sent: 3-character e-mail, 320-character e-mail, 1024-character password, 256-character name', async () => {
  const host = fakeHost({ [SIGN_UP]: () => jsonResponse({ player: { id: player } }, 201, { 'x-csrf-token': 'rotated-1' }) });
  const client = newClient(host);
  const email = `${'a'.repeat(318)}@b`;
  assert.equal(email.length, 320);

  await client.session.signUpEmail({ email, password: 'p'.repeat(1024), displayName: 'n'.repeat(256) });

  const body = JSON.parse(host.last(SIGN_UP).body);
  assert.equal(body.email.length, 320);
  assert.equal(body.password.length, 1024);
  assert.equal(body.display_name.length, 256);
  await client.dispose();
});

test('E4 a wrong password (CSRF-accepted 403) is attempted once and a plain CSRF 403 is re-sent once with a fresh grant', async () => {
  const wrong = fakeHost({ [SIGN_IN]: () => textResponse('permission denied', 403, 'rotated-1') });
  const first = newClient(wrong);
  const error = await rejection(first.session.signInEmail({ email: 'p@example.test', password: CURRENT }));
  assert.equal(error.kind, ErrorKind.Auth);
  assert.equal(error.status, 403);
  assert.equal(wrong.count(SIGN_IN), 1, 'a wrong password must not burn a second attempt (SPEC-0159 B7)');
  assert.equal(first.session.state.status, 'signedOut');
  await first.dispose();

  const coded = fakeHost({ [SIGN_IN]: () => jsonResponse({ code: 'credential_rejected', message: 'rejected' }, 403) });
  const second = newClient(coded);
  const codedError = await rejection(second.session.signInEmail({ email: 'p@example.test', password: CURRENT }));
  assert.equal(codedError.code, 'credential_rejected');
  assert.equal(coded.count(SIGN_IN), 1, 'a machine-coded 403 can only come from the endpoint');
  await second.dispose();

  const stale = fakeHost({
    [SIGN_IN]: sequence(
      () => textResponse('permission denied', 403),
      (entry) => {
        assert.equal(entry.headers.get('x-csrf-token'), 'grant-2');
        return jsonResponse({ player: { id: player } }, 200, { 'x-csrf-token': 'rotated-2' });
      },
    ),
  });
  const third = newClient(stale);
  assert.equal((await third.session.signInEmail({ email: 'p@example.test', password: CURRENT })).status, 'authenticated');
  assert.equal(stale.count(SIGN_IN), 2);
  assert.equal(stale.count(CSRF), 2);
  await third.dispose();
});

test('E5 a successful e-mail sign-in, sign-up and guest upgrade each clear the stored guest bootstrap', async () => {
  const cases = [
    ['signInEmail', SIGN_IN, (client) => client.session.signInEmail({ email: 'p@example.test', password: CURRENT })],
    ['signUpEmail', SIGN_UP, (client) => client.session.signUpEmail({ email: 'p@example.test', password: CURRENT, displayName: 'P' })],
    ['upgradeGuest', UPGRADE, (client) => client.session.upgradeGuest({ email: 'p@example.test', password: CURRENT, displayName: 'P' })],
  ];
  for (const [name, path, act] of cases) {
    // a server that does not report is_guest: only the explicit post-credential clear can drop the capability
    const host = fakeHost({
      [GUEST]: () => jsonResponse({ player: { id: player, is_guest: true } }, 200, { 'x-csrf-token': 'rotated-g' }),
      [path]: () => jsonResponse({ player: { id: player } }, 200, { 'x-csrf-token': 'rotated-1' }),
    });
    const store = createMemoryGuestBootstrapStore();
    const client = newClient(host, { guestBootstrap: store });
    await client.session.signInGuest();
    const token = JSON.parse(host.last(GUEST).body).bootstrap_token;
    assert.equal(await store.get(scope), token, `${name}: the guest capability exists before the upgrade`);

    await act(client);
    await tick();

    assert.equal(host.count(path), 1, name);
    assert.equal(await store.get(scope), undefined, `${name} must clear the capability`);
    await client.dispose();
  }
});

test('E6 account_banned on sign-in, sign-up and upgrade becomes banned, is sent once and keeps the stored bootstrap', async () => {
  const banned = () => jsonResponse({ code: ACCOUNT_BANNED_CODE, message: 'account banned' }, 403);
  for (const [name, path, act] of [
    ['signInEmail', SIGN_IN, (client) => client.session.signInEmail({ email: 'p@example.test', password: CURRENT })],
    ['signUpEmail', SIGN_UP, (client) => client.session.signUpEmail({ email: 'p@example.test', password: CURRENT, displayName: 'P' })],
    ['upgradeGuest', UPGRADE, (client) => client.session.upgradeGuest({ email: 'p@example.test', password: CURRENT, displayName: 'P' })],
  ]) {
    const host = fakeHost({
      [GUEST]: () => jsonResponse({ player: { id: player, is_guest: true } }, 200, { 'x-csrf-token': 'rotated-g' }),
      [path]: banned,
    });
    const store = createMemoryGuestBootstrapStore();
    const client = newClient(host, { guestBootstrap: store });
    await client.session.signInGuest();
    const token = JSON.parse(host.last(GUEST).body).bootstrap_token;

    const error = await rejection(act(client));

    assert.equal(error.kind, ErrorKind.Auth, name);
    assert.equal(error.code, ACCOUNT_BANNED_CODE, name);
    assert.equal(error.status, 403, name);
    assert.equal(client.session.state.status, 'banned', name);
    assert.equal(host.count(path), 1, `${name}: a banned answer is never re-sent`);
    await tick();
    assert.equal(await store.get(scope), token, `${name}: a banned answer never deletes the capability`);
    await client.dispose();
  }
});

test('E7 other rejections map like the guest endpoint: 4xx/5xx Http is reauthRequired, 401 is signedOut', async () => {
  for (const [status, expectedKind, expectedState] of [
    [400, ErrorKind.Http, 'reauthRequired'],
    [409, ErrorKind.Http, 'reauthRequired'],
    [429, ErrorKind.Http, 'reauthRequired'],
    [500, ErrorKind.Http, 'reauthRequired'],
    [401, ErrorKind.Auth, 'signedOut'],
  ]) {
    const host = fakeHost({ [SIGN_UP]: () => textResponse('rejected', status, 'rotated-1') });
    const client = newClient(host);

    const error = await rejection(client.session.signUpEmail({ email: 'p@example.test', password: CURRENT, displayName: 'P' }));

    assert.equal(error.kind, expectedKind, String(status));
    assert.equal(error.status, status);
    assert.equal(client.session.state.status, expectedState, String(status));
    assert.equal(host.count(SIGN_UP), 1);
    assertNoLeak(host, client, [CURRENT], [SIGN_UP], [error]);
    await client.dispose();
  }
});

test('E8 response loss after sign-in does one session probe and never re-sends the credentials', async () => {
  const lost = fakeHost({ [SIGN_IN]: () => { throw new Error('connection reset'); } });
  const probed = newClient(lost);
  const established = await probed.session.signInEmail({ email: 'p@example.test', password: CURRENT });
  assert.equal(established.status, 'authenticated');
  assert.equal(lost.count(SIGN_IN), 1);
  assert.equal(lost.count(SESSION), 1);
  await probed.dispose();

  const gone = fakeHost({ [SIGN_IN]: () => { throw new Error('connection reset'); }, [SESSION]: () => textResponse('unauthorized', 401) });
  const client = newClient(gone);
  const error = await rejection(client.session.signInEmail({ email: 'p@example.test', password: CURRENT }));
  assert.equal(error.kind, ErrorKind.UnknownOutcome);
  assert.equal(error.deliveryState, 'uncertain');
  assert.equal(error.operation, 'sign_in_email');
  assert.equal(client.session.state.status, 'reauthRequired');
  assert.equal(gone.count(SIGN_IN), 1);
  assertNoLeak(gone, client, [CURRENT], [SIGN_IN], [error]);
  await client.dispose();
});

test('E9 e-mail sign-in fences a client that was disposed or re-authenticated while the request was in flight', async () => {
  const held = deferred();
  const host = fakeHost({ [SIGN_IN]: () => held.promise });
  const client = newClient(host);
  const pending = rejection(client.session.signInEmail({ email: 'p@example.test', password: CURRENT }));
  await until(() => host.count(SIGN_IN) === 1, 'sign-in POST');
  await client.dispose();
  held.resolve(jsonResponse({ player: { id: player } }, 200, { 'x-csrf-token': 'rotated-1' }));
  const error = await pending;
  assert.equal(error.kind, ErrorKind.Disposed);
  assert.equal(client.session.state.status, 'disposed');
});

test('E10 e-mail auth leaves a pending OAuth browser binding alone and does not relax the callback gate', async () => {
  const storage = fakeSessionStorage();
  storage.map.set('crx-oauth-pending:v1', JSON.stringify({ state: 'state-1', provider: 'google', intent: 'signin', startedAt: Date.now() }));
  const host = fakeHost({ [SIGN_IN]: () => jsonResponse({ player: { id: player } }, 200, { 'x-csrf-token': 'rotated-1' }) });
  const client = newClient(host);

  await withSessionStorage(storage, async () => {
    await client.session.signInEmail({ email: 'p@example.test', password: CURRENT });
    assert.equal(storage.map.size, 1, 'e-mail sign-in neither writes nor consumes the OAuth record');
    const mismatch = await rejection(client.session.completeOAuth({ provider: 'google', code: 'code', state: 'other-state' }));
    assert.equal(mismatch.code, 'oauth_binding_mismatch');
  });
  assert.equal(host.requests.some((entry) => entry.path.startsWith('/v1/auth/callback/')), false);
  await client.dispose();
});

test('E11 a call that never left the client (CSRF grant failure, aborted signal) returns the state to what it was', async () => {
  const noGrant = fakeHost({ [CSRF]: () => textResponse('internal error', 500) });
  const first = newClient(noGrant);
  const states = listen(first);
  const grantError = await rejection(first.session.signInEmail({ email: 'p@example.test', password: CURRENT }));
  assert.equal(grantError.kind, ErrorKind.Http);
  assert.equal(grantError.status, 500);
  assert.equal(grantError.operation, 'sign_in_email');
  assert.equal(noGrant.count(SIGN_IN), 0, 'the password was never sent');
  assert.equal(first.session.state.status, 'signedOut');
  assert.deepEqual(states.map(({ status }) => status), ['authenticating', 'signedOut']);
  assertNoLeak(noGrant, first, [CURRENT], [], [grantError], states);
  await first.dispose();

  const guest = guestHost();
  const second = newClient(guest);
  await second.session.signInGuest();
  const before = second.session.state;
  const abort = new AbortController();
  abort.abort();
  const cancelled = await rejection(second.session.upgradeGuest(upgradeInput, { signal: abort.signal }));
  assert.equal(cancelled.kind, ErrorKind.Cancelled);
  assert.equal(guest.count(UPGRADE), 0);
  assert.strictEqual(second.session.state, before, 'a live guest session survives a call that never left');
  await second.dispose();

});

test('E12 a second auth call that never left the client does not strand the state of the call it fenced', async () => {
  const held = deferred();
  const host = fakeHost({ [SIGN_IN]: () => held.promise });
  const client = newClient(host);
  const first = rejection(client.session.signInEmail({ email: 'p@example.test', password: CURRENT }));
  await until(() => host.count(SIGN_IN) === 1, 'first sign-in POST');
  assert.equal(client.session.state.status, 'authenticating');
  const abort = new AbortController();
  abort.abort();
  // queued behind the origin lock the first call holds; it fences the first call the moment it starts
  const second = rejection(client.session.signInEmail({ email: 'p@example.test', password: NEXT }, { signal: abort.signal }));
  held.resolve(jsonResponse({ player: { id: player } }, 200, { 'x-csrf-token': 'rotated-1' }));

  assert.equal((await first).kind, ErrorKind.ScopeChanged);
  assert.equal((await second).kind, ErrorKind.Cancelled);
  assert.equal(client.session.state.status, 'reauthRequired', 'not stuck in the fenced call\'s `authenticating`');
  assert.equal(host.count(SIGN_IN), 1, 'the cancelled second call never reached the network');
  await client.dispose();
});

test('E13 an abort after dispatch is uncertain like any lost response: UnknownOutcome, never re-sent, restore() decides', async () => {
  // The caller's signal is aborted, so the single session probe is rejected before it leaves the client: the state
  // cannot be confirmed and goes to reauthRequired (same as the published SDK), never to a silent Cancelled.
  const cases = [
    ['signInEmail', SIGN_IN, 'sign_in_email', (client, signal) => client.session.signInEmail({ email: 'p@example.test', password: CURRENT }, { signal })],
    ['signUpEmail', SIGN_UP, 'sign_up_email', (client, signal) => client.session.signUpEmail({ email: 'p@example.test', password: CURRENT, displayName: 'P' }, { signal })],
  ];
  for (const [label, path, operation, call] of cases) {
    const host = fakeHost({ [path]: hangUntilAborted, [SESSION]: () => textResponse('unauthorized', 401) });
    const client = newClient(host);
    const abort = new AbortController();
    const pending = rejection(call(client, abort.signal));
    await until(() => host.count(path) === 1, `${label} POST`);
    abort.abort();
    const error = await pending;
    assert.equal(error.kind, ErrorKind.UnknownOutcome, label);
    assert.equal(error.deliveryState, 'uncertain');
    assert.equal(error.operation, operation);
    assert.equal(host.count(path), 1, 'never re-sent');
    assert.equal(client.session.state.status, 'reauthRequired');
    assertNoLeak(host, client, [CURRENT], [path], [error]);
    await client.dispose();
  }

  const guest = guestHost({ [UPGRADE]: hangUntilAborted });
  const client = newClient(guest);
  await client.session.signInGuest();
  const abort = new AbortController();
  const pending = rejection(client.session.upgradeGuest(upgradeInput, { signal: abort.signal }));
  await until(() => guest.count(UPGRADE) === 1, 'upgrade POST');
  abort.abort();
  const error = await pending;
  assert.equal(error.kind, ErrorKind.UnknownOutcome);
  assert.equal(error.deliveryState, 'uncertain');
  assert.equal(error.operation, 'upgrade_guest');
  assert.equal(guest.count(UPGRADE), 1);
  assert.equal(client.session.state.status, 'reauthRequired', 'whether the upgrade committed is unknown: restore() decides');
  await client.dispose();
});

test('E14 a CSRF re-send whose fresh grant cannot be fetched never left the client: the state returns to what it was', async () => {
  // The first POST was sent (and refused by the CSRF layer); the re-send fails before its own POST, so the latest
  // attempt sent nothing and the credential outcome is not uncertain.
  const grants = () => {
    let issued = 0;
    return () => {
      issued += 1;
      if (issued > 1) return textResponse('internal error', 500);
      return jsonResponse({ token: 'grant-1' }, 200, { 'x-csrf-token': 'grant-1' });
    };
  };

  const signIn = fakeHost({ [CSRF]: grants(), [SIGN_IN]: () => textResponse('permission denied', 403) });
  const first = newClient(signIn);
  const states = listen(first);
  const error = await rejection(first.session.signInEmail({ email: 'p@example.test', password: CURRENT }));
  assert.equal(error.kind, ErrorKind.Http);
  assert.equal(error.status, 500, 'the grant failure surfaces as is');
  assert.equal(error.deliveryState, null);
  assert.equal(signIn.count(SIGN_IN), 1, 'the credential was sent once and never again');
  assert.equal(signIn.count(SESSION), 0, 'no probe: nothing of the latest attempt reached the server');
  assert.equal(first.session.state.status, 'signedOut', 'not reauthRequired');
  assert.deepEqual(states.map(({ status }) => status), ['authenticating', 'signedOut']);
  await first.dispose();

  const guest = guestHost({ [UPGRADE]: () => textResponse('permission denied', 403) });
  const base = guest.fetch;
  let grantsIssued = 0;
  guest.fetch = async (url, options = {}) => {
    if (new URL(url).pathname === CSRF) {
      grantsIssued += 1;
      guest.requests.push({ path: CSRF, url, search: '', method: 'GET', headers: options.headers, body: undefined, options });
      if (grantsIssued > 1) return textResponse('internal error', 500);
      return jsonResponse({ token: 'grant-1' }, 200, { 'x-csrf-token': 'grant-1' });
    }
    return base(url, options);
  };
  const second = newClient(guest);
  await second.session.signInGuest();
  const before = second.session.state;
  const probes = guest.count(SESSION);
  const upgradeError = await rejection(second.session.upgradeGuest(upgradeInput));
  assert.equal(upgradeError.kind, ErrorKind.Http);
  assert.equal(upgradeError.status, 500);
  assert.equal(guest.count(UPGRADE), 1);
  assert.equal(guest.count(SESSION), probes, 'no probe');
  assert.strictEqual(second.session.state, before, 'the live guest session is exactly as it was');
  await second.dispose();
});

// ─── upgradeGuest ──────────────────────────────────────────────────────────

const upgradeInput = { email: 'p@example.test', password: CURRENT, displayName: 'Pilot' };

function guestHost(extra = {}) {
  const host = fakeHost({
    [GUEST]: () => jsonResponse({ player: { id: player, is_guest: true } }, 200, { 'x-csrf-token': 'rotated-g' }),
    ...extra,
  });
  host.session = { environment_id: env, player_id: player, session_id: session, is_guest: true };
  return host;
}

test('U1 upgradeGuest posts the wire body, replaces the session on the same player and drops the guest capability', async () => {
  const host = guestHost({
    [UPGRADE]: (_entry, self) => {
      self.session = { environment_id: env, player_id: player, session_id: otherSession, is_guest: false, displayName: 'Pilot', email: 'p@example.test' };
      return jsonResponse({ player: { id: player, is_guest: false }, tokens: { session_token: 'replacement-secret' } }, 200, { 'x-csrf-token': 'rotated-1' });
    },
  });
  const store = createMemoryGuestBootstrapStore();
  const client = newClient(host, { guestBootstrap: store });
  const guest = await client.session.signInGuest();
  assert.equal(guest.isGuest, true);
  const states = listen(client);

  const upgraded = await client.session.upgradeGuest(upgradeInput);
  await tick();

  assert.equal(upgraded.status, 'authenticated');
  assert.equal(upgraded.playerId, player, 'the PlayerId is stable');
  assert.equal(upgraded.sessionId, otherSession, 'a replacement session');
  assert.equal(upgraded.isGuest, false);
  assert.equal(upgraded.email, 'p@example.test');
  assert.equal(upgraded.generation, guest.generation + 1n);
  assert.deepEqual(states.map(({ status }) => status), ['authenticating', 'authenticated']);
  const post = host.last(UPGRADE);
  assert.equal(post.method, 'POST');
  assert.equal(post.options.credentials, 'include');
  assert.equal(post.headers.get('x-crx-env'), env);
  assert.equal(post.headers.get('x-csrf-token'), 'rotated-g', 'the token rotated by the guest sign-in is reused');
  assert.deepEqual(JSON.parse(post.body), { email: 'p@example.test', password: CURRENT, display_name: 'Pilot' });
  assert.equal(host.count(UPGRADE), 1);
  assert.equal(await store.get(scope), undefined);
  assertNoLeak(host, client, [CURRENT, 'replacement-secret'], [UPGRADE], [], states);
  await client.dispose();
});

test('U2 upgradeGuest without an authenticated session fails locally with Auth and sends nothing', async () => {
  const host = guestHost();
  const client = newClient(host);
  const error = await rejection(client.session.upgradeGuest(upgradeInput));
  assert.equal(error.kind, ErrorKind.Auth);
  assert.equal(error.status, null);
  assert.equal(host.requests.length, 0);
  assert.equal(client.session.state.status, 'signedOut');
  await client.dispose();
});

test('U3 a refused upgrade (409/400/422/429, any 4xx) keeps the guest session exactly as it was and keeps the capability', async () => {
  for (const status of [409, 400, 422, 429, 404]) {
    const host = guestHost({ [UPGRADE]: () => textResponse('rejected', status, 'rotated-1') });
    const store = createMemoryGuestBootstrapStore();
    const client = newClient(host, { guestBootstrap: store });
    await client.session.signInGuest();
    const token = JSON.parse(host.last(GUEST).body).bootstrap_token;
    const before = client.session.state;
    const states = listen(client);

    const error = await rejection(client.session.upgradeGuest(upgradeInput));

    assert.equal(error.kind, ErrorKind.Http, String(status));
    assert.equal(error.status, status);
    assert.strictEqual(client.session.state, before, 'nothing changed on the server, so nothing changes in the SDK');
    assert.deepEqual(states.map(({ status: name }) => name), ['authenticating', 'authenticated']);
    assert.equal(host.count(UPGRADE), 1);
    await tick();
    assert.equal(await store.get(scope), token);
    assertNoLeak(host, client, [CURRENT], [UPGRADE], [error], states);
    await client.dispose();
  }
});

test('U4 an endpoint 403 is attempted once and signs the client out; a 401 does the same; the capability stays', async () => {
  for (const [status, rotated] of [[403, 'rotated-1'], [401, 'rotated-1']]) {
    const host = guestHost({ [UPGRADE]: () => textResponse('permission denied', status, rotated) });
    const store = createMemoryGuestBootstrapStore();
    const client = newClient(host, { guestBootstrap: store });
    await client.session.signInGuest();
    const token = JSON.parse(host.last(GUEST).body).bootstrap_token;

    const error = await rejection(client.session.upgradeGuest(upgradeInput));

    assert.equal(error.kind, ErrorKind.Auth, String(status));
    assert.equal(error.status, status);
    assert.equal(host.count(UPGRADE), 1, 'credentials must not be re-sent after an endpoint decision');
    assert.equal(client.session.state.status, 'signedOut');
    await tick();
    assert.equal(await store.get(scope), token);
    await client.dispose();
  }
});

test('U5 upgradeGuest rejects out-of-bounds input locally and leaves the session as it was', async () => {
  const host = guestHost();
  const client = newClient(host);
  await client.session.signInGuest();
  const before = client.session.state;
  const sent = host.requests.length;
  for (const input of [
    undefined,
    {},
    { ...upgradeInput, email: 'ab' },
    { ...upgradeInput, password: '' },
    { ...upgradeInput, password: 'x'.repeat(1025) },
    { ...upgradeInput, displayName: '' },
    { ...upgradeInput, displayName: 'x'.repeat(257) },
    { ...upgradeInput, displayName: undefined },
  ]) {
    const error = await rejection(client.session.upgradeGuest(input));
    assert.equal(error.kind, ErrorKind.Contract, JSON.stringify(input));
    assert.equal(error.status, null);
  }
  assert.equal(host.requests.length, sent);
  assert.strictEqual(client.session.state, before);
  await client.dispose();
});

test('U6 response loss after upgradeGuest: a registered session is success, a still-guest session is uncertain, no session is reauthRequired', async () => {
  const lose = () => { throw new Error('connection reset'); };

  const committed = guestHost({
    [UPGRADE]: (_entry, self) => {
      self.session = { environment_id: env, player_id: player, session_id: otherSession, is_guest: false };
      return lose();
    },
  });
  const first = newClient(committed);
  await first.session.signInGuest();
  const upgraded = await first.session.upgradeGuest(upgradeInput);
  assert.equal(upgraded.isGuest, false);
  assert.equal(upgraded.sessionId, otherSession);
  assert.equal(committed.count(UPGRADE), 1);
  await first.dispose();

  const notCommitted = guestHost({ [UPGRADE]: lose });
  const second = newClient(notCommitted);
  await second.session.signInGuest();
  const error = await rejection(second.session.upgradeGuest(upgradeInput));
  assert.equal(error.kind, ErrorKind.UnknownOutcome);
  assert.equal(error.deliveryState, 'uncertain');
  assert.equal(error.operation, 'upgrade_guest');
  assert.equal(second.session.state.status, 'authenticated');
  assert.equal(second.session.state.isGuest, true, 'the live guest session keeps playing');
  assert.equal(notCommitted.count(UPGRADE), 1);
  await second.dispose();

  // the server revoked every old session and the replacement cookie never arrived: only a fresh sign-in recovers
  const revoked = guestHost({
    [UPGRADE]: lose,
    [SESSION]: (_entry, self) => (self.count(UPGRADE) > 0 ? textResponse('unauthorized', 401) : jsonResponse(self.session)),
  });
  const third = newClient(revoked);
  await third.session.signInGuest();
  const lost = await rejection(third.session.upgradeGuest(upgradeInput));
  assert.equal(lost.kind, ErrorKind.UnknownOutcome);
  assert.equal(lost.operation, 'upgrade_guest');
  assert.equal(third.session.state.status, 'reauthRequired');
  assert.equal(revoked.count(UPGRADE), 1);
  await third.dispose();
});

test('U7 a 5xx after dispatch is uncertain, never a refusal: a registered session is success, a still-guest session stays, no session is reauthRequired', async () => {
  // The server may have committed the upgrade before it failed (emit/JWT signing run after the commit), and a gateway
  // 502/504 can swallow a committed answer: only 4xx is a definite refusal that proves nothing changed.
  for (const status of [500, 502, 504]) {
    const rotated = status === 500 ? 'rotated-1' : undefined;

    const committed = guestHost({
      [UPGRADE]: (_entry, self) => {
        self.session = { environment_id: env, player_id: player, session_id: otherSession, is_guest: false };
        return textResponse('internal error', status, rotated);
      },
    });
    const first = newClient(committed);
    await first.session.signInGuest();
    const probesBefore = committed.count(SESSION);
    const upgraded = await first.session.upgradeGuest(upgradeInput);
    assert.equal(upgraded.status, 'authenticated', String(status));
    assert.equal(upgraded.isGuest, false, 'the committed upgrade is a success');
    assert.equal(upgraded.sessionId, otherSession);
    assert.equal(committed.count(UPGRADE), 1, 'never re-sent');
    assert.equal(committed.count(SESSION), probesBefore + 1, 'exactly one probe');
    await first.dispose();

    const notCommitted = guestHost({ [UPGRADE]: () => textResponse('bad gateway', status, rotated) });
    const store = createMemoryGuestBootstrapStore();
    const second = newClient(notCommitted, { guestBootstrap: store });
    await second.session.signInGuest();
    const token = JSON.parse(notCommitted.last(GUEST).body).bootstrap_token;
    const stillGuestProbes = notCommitted.count(SESSION);
    const states = listen(second);
    const error = await rejection(second.session.upgradeGuest(upgradeInput));
    assert.equal(error.kind, ErrorKind.UnknownOutcome, String(status));
    assert.equal(error.deliveryState, 'uncertain');
    assert.equal(error.operation, 'upgrade_guest');
    assert.equal(error.status, status, 'the server answer stays visible');
    assert.equal(second.session.state.status, 'authenticated');
    assert.equal(second.session.state.isGuest, true, 'the live guest session keeps playing and is not stale');
    assert.equal(notCommitted.count(UPGRADE), 1);
    assert.equal(notCommitted.count(SESSION), stillGuestProbes + 1);
    assert.equal(states.at(-1).status, 'authenticated');
    await tick();
    assert.equal(await store.get(scope), token, 'an uncertain upgrade keeps the guest capability');
    assertNoLeak(notCommitted, second, [CURRENT], [UPGRADE], [error], states);
    await second.dispose();

    const revoked = guestHost({
      [UPGRADE]: () => textResponse('internal error', status, rotated),
      [SESSION]: (_entry, self) => (self.count(UPGRADE) > 0 ? textResponse('unauthorized', 401) : jsonResponse(self.session)),
    });
    const third = newClient(revoked);
    await third.session.signInGuest();
    const lost = await rejection(third.session.upgradeGuest(upgradeInput));
    assert.equal(lost.kind, ErrorKind.UnknownOutcome, String(status));
    assert.equal(lost.operation, 'upgrade_guest');
    assert.equal(third.session.state.status, 'reauthRequired');
    assert.equal(revoked.count(UPGRADE), 1);
    await third.dispose();
  }
});

// ─── changePassword ────────────────────────────────────────────────────────

test('P1 changePassword maps the wire body, ends every session and fences the old scope', async () => {
  const host = fakeHost({
    [PASSWORD]: () => jsonResponse(null, 204, { 'x-csrf-token': 'rotated-1' }),
    [SIGN_IN]: () => jsonResponse({ player: { id: player } }, 200, { 'x-csrf-token': 'rotated-2' }),
    '/v1/example/profile': () => jsonResponse({ ok: true }),
    '/v1/realtime/tickets': () => jsonResponse({ ticket: 'one-use-ticket' }),
  });
  const adapter = createBrowserAdapter({ journal: 'memory', navigator: {}, BroadcastChannel: null });
  const published = [];
  const browser = { ...adapter, publish(event) { published.push(event); adapter.publish(event); } };
  const client = await signedIn(host, { browser, realtime: realtimeOptions });
  const plugin = client.plugin(neutralBinding());
  const socket = await connectRealtime(client);
  assert.equal(client.realtime.state.status, 'ready');
  const generation = client.generation;
  published.length = 0;
  const states = listen(client);

  const result = await client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT });

  assert.deepEqual(result, { status: 'signedOut' });
  assert.equal(client.session.state.status, 'signedOut');
  assert.deepEqual(states.map(({ status }) => status), ['signedOut']);
  assert.equal(client.generation, generation + 1n);
  assert.deepEqual(published, [{ type: 'scopeInvalidated', generation }], 'other tabs fence the old scope');
  assert.equal(socket.closeCode, 4001, 'the realtime socket of the dead session is closed');
  assert.equal(client.realtime.state.status, 'idle');
  const post = host.last(PASSWORD);
  assert.equal(post.method, 'POST');
  assert.equal(post.headers.get('x-csrf-token'), 'grant-1');
  assert.equal(post.options.credentials, 'include');
  assert.deepEqual(JSON.parse(post.body), { old_password: CURRENT, new_password: NEXT });
  assert.equal(host.count(PASSWORD), 1);
  const fenced = await rejection(plugin.queries.profile({ value: true }));
  assert.equal(fenced.kind, ErrorKind.ScopeChanged);
  assert.equal(host.count('/v1/example/profile'), 0);

  await client.session.signInEmail({ email: 'player@example.test', password: NEXT });
  assert.equal(host.count(CSRF), 2, 'the CSRF token is cleared with the session');
  assert.equal(host.last(SIGN_IN).headers.get('x-csrf-token'), 'grant-2');
  assertNoPasswordLeak({ requests: host.requests.filter((entry) => entry.path !== SIGN_IN) }, client, [fenced], states);
  await client.dispose();
  await adapter.dispose();
});

test('P2 a CSRF-accepted 403 is a rejected current password: sent once, session kept', async () => {
  const host = fakeHost({
    [PASSWORD]: () => textResponse('permission denied', 403, 'rotated-1'),
    [REFRESH]: () => jsonResponse(null, 204, { 'x-csrf-token': 'rotated-2' }),
  });
  const client = await signedIn(host);
  const before = client.session.state;
  const generation = client.generation;
  const states = listen(client);

  const error = await rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));

  assert.equal(error.kind, ErrorKind.Http);
  assert.equal(error.status, 403);
  assert.equal(error.code, null);
  assert.equal(error.reason, 'current_password_rejected');
  assert.equal(error.operation, 'change_password');
  assert.equal(host.count(PASSWORD), 1);
  assert.equal(host.count(CSRF), 1);
  assert.strictEqual(client.session.state, before);
  assert.equal(client.generation, generation);
  assert.deepEqual(states, []);

  await client.session.refresh();
  assert.equal(host.last(REFRESH).headers.get('x-csrf-token'), 'rotated-1');
  assertNoPasswordLeak(host, client, [error], states);
  await client.dispose();
});

test('P3 changePassword recovers from one CSRF rejection and then signs out', async () => {
  const host = fakeHost({
    [PASSWORD]: sequence(
      () => textResponse('permission denied', 403),
      (entry) => {
        assert.equal(entry.headers.get('x-csrf-token'), 'grant-2');
        return jsonResponse(null, 204, { 'x-csrf-token': 'rotated-1' });
      },
    ),
  });
  const client = await signedIn(host);
  const states = listen(client);

  const result = await client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT });

  assert.deepEqual(result, { status: 'signedOut' });
  assert.equal(host.count(PASSWORD), 2);
  assert.equal(host.count(CSRF), 2);
  assertNoPasswordLeak(host, client, [], states);
  await client.dispose();
});

test('P4 a CSRF rejection followed by a CSRF-accepted 403 is a rejected current password', async () => {
  const host = fakeHost({
    [PASSWORD]: sequence(
      () => textResponse('permission denied', 403),
      () => textResponse('permission denied', 403, 'rotated-1'),
    ),
  });
  const client = await signedIn(host);
  const before = client.session.state;

  const error = await rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));

  assert.equal(error.kind, ErrorKind.Http);
  assert.equal(error.status, 403);
  assert.equal(error.reason, 'current_password_rejected');
  assert.equal(error.operation, 'change_password');
  assert.equal(host.count(PASSWORD), 2);
  assert.strictEqual(client.session.state, before);
  assertNoPasswordLeak(host, client, [error]);
  await client.dispose();
});

test('P5 two CSRF rejections surface as Auth 403 without a password reason', async () => {
  const host = fakeHost({ [PASSWORD]: () => textResponse('permission denied', 403) });
  const client = await signedIn(host);
  const before = client.session.state;

  const error = await rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));

  assert.equal(error.kind, ErrorKind.Auth);
  assert.equal(error.status, 403);
  assert.equal(error.reason, null);
  assert.equal(error.operation, 'change_password');
  assert.equal(host.count(PASSWORD), 2);
  assert.strictEqual(client.session.state, before);
  assertNoPasswordLeak(host, client, [error]);
  await client.dispose();
});

test('P6 a 400 password-policy rejection keeps the session and is not retried', async () => {
  const host = fakeHost({ [PASSWORD]: () => textResponse('password must be 8..128 characters', 400, 'rotated-1') });
  const client = await signedIn(host);
  const before = client.session.state;

  const error = await rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));

  assert.equal(error.kind, ErrorKind.Http);
  assert.equal(error.status, 400);
  assert.equal(error.reason, null);
  assert.equal(error.operation, 'change_password');
  assert.equal(host.count(PASSWORD), 1);
  assert.strictEqual(client.session.state, before);
  assertNoPasswordLeak(host, client, [error]);
  await client.dispose();
});

test('P6b a 429 rate limit keeps the session and is not retried', async () => {
  const host = fakeHost({ [PASSWORD]: () => textResponse('rate limited', 429, 'rotated-1') });
  const client = await signedIn(host);
  const before = client.session.state;

  const error = await rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));

  assert.equal(error.kind, ErrorKind.Http);
  assert.equal(error.status, 429);
  assert.equal(host.count(PASSWORD), 1);
  assert.strictEqual(client.session.state, before);
  await client.dispose();
});

test('P7 changePassword 401 marks the session reauthRequired once', async () => {
  const host = fakeHost({ [PASSWORD]: () => textResponse('unauthorized', 401, 'rotated-1') });
  const client = await signedIn(host);
  const states = listen(client);

  const error = await rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));

  assert.equal(error.kind, ErrorKind.Auth);
  assert.equal(error.status, 401);
  assert.equal(error.operation, 'change_password');
  assert.equal(client.session.state.status, 'reauthRequired');
  assert.deepEqual(states.map(({ status }) => status), ['reauthRequired']);
  assert.equal(host.count(PASSWORD), 1);
  assertNoPasswordLeak(host, client, [error], states);
  await client.dispose();
});

test('P8 changePassword response loss is uncertain: reauthRequired, no resend and no session probe', async () => {
  const host = fakeHost({ [PASSWORD]: () => { throw new Error('connection reset'); } });
  const client = await signedIn(host);
  const probes = host.count(SESSION);
  const states = listen(client);

  const error = await rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));

  assert.equal(error.kind, ErrorKind.UnknownOutcome);
  assert.equal(error.deliveryState, 'uncertain');
  assert.equal(error.operation, 'change_password');
  assert.equal(client.session.state.status, 'reauthRequired');
  assert.deepEqual(states.map(({ status }) => status), ['reauthRequired']);
  assert.equal(host.count(PASSWORD), 1);
  assert.equal(host.count(SESSION), probes);
  assertNoPasswordLeak(host, client, [error], states);
  await client.dispose();
});

test('P9 a 5xx or a non-204 success from change-password is uncertain', async () => {
  const cases = [
    [() => textResponse('internal error', 500, 'rotated-1'), 500],
    [() => jsonResponse({ ok: true }, 200, { 'x-csrf-token': 'rotated-1' }), 200],
  ];
  for (const [respond, status] of cases) {
    const host = fakeHost({ [PASSWORD]: respond });
    const client = await signedIn(host);

    const error = await rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));

    assert.equal(error.kind, ErrorKind.UnknownOutcome, String(status));
    assert.equal(error.status, status);
    assert.equal(error.deliveryState, 'uncertain');
    assert.equal(error.operation, 'change_password');
    assert.equal(client.session.state.status, 'reauthRequired');
    assert.equal(host.count(PASSWORD), 1);
    assertNoPasswordLeak(host, client, [error]);
    await client.dispose();
  }
});

test('P10 changePassword rejects out-of-bounds input locally; a guest is left to the server', async () => {
  const host = fakeHost({ [PASSWORD]: () => textResponse('permission denied', 403, 'rotated-1') });
  const client = await signedIn(host);
  const before = client.session.state;
  const sent = host.requests.length;
  const errors = [];
  for (const input of [
    undefined,
    { newPassword: NEXT },
    { currentPassword: CURRENT, newPassword: '' },
    { currentPassword: CURRENT, newPassword: 'x'.repeat(1025) },
    { currentPassword: 'a\nb', newPassword: NEXT },
    { currentPassword: CURRENT, newPassword: 7 },
    { old_password: CURRENT, new_password: NEXT },
  ]) {
    const error = await rejection(client.session.changePassword(input));
    errors.push(error);
    assert.equal(error.kind, ErrorKind.Contract, JSON.stringify(input));
    assert.equal(error.status, null);
    assert.equal(error.operation, 'change_password');
  }
  assert.equal(host.requests.length, sent);
  assert.strictEqual(client.session.state, before);
  assertNoPasswordLeak(host, client, errors);
  await client.dispose();

  const guest = guestHost({ [PASSWORD]: () => textResponse('permission denied', 403, 'rotated-1') });
  const guestClient = await signedIn(guest);
  const guestError = await rejection(guestClient.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));
  assert.equal(guestError.kind, ErrorKind.Http);
  assert.equal(guestError.reason, 'current_password_rejected');
  assert.equal(guest.count(PASSWORD), 1);
  assert.equal(guestClient.session.state.status, 'authenticated');
  await guestClient.dispose();
});

test('P11 changePassword without a session or with an aborted signal sends nothing', async () => {
  const host = fakeHost();
  const client = newClient(host);
  const signedOut = await rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));
  assert.equal(signedOut.kind, ErrorKind.Auth);
  assert.equal(signedOut.status, null);
  assert.equal(signedOut.operation, 'change_password');
  assert.equal(host.requests.length, 0);

  await client.session.restore();
  const sent = host.requests.length;
  const abort = new AbortController();
  abort.abort();
  const cancelled = await rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }, { signal: abort.signal }));
  assert.equal(cancelled.kind, ErrorKind.Cancelled);
  assert.equal(cancelled.operation, 'change_password');
  assert.equal(host.requests.length, sent);
  assert.equal(client.session.state.status, 'authenticated');
  assertNoPasswordLeak(host, client, [signedOut, cancelled]);
  await client.dispose();
});

test('P12 dispose while changePassword is in flight wins over the result', async () => {
  for (const settle of ['abort', 'late-204']) {
    const held = deferred();
    const host = fakeHost({
      [PASSWORD]: (entry) => {
        if (settle === 'abort') entry.options.signal.addEventListener('abort', () => held.reject(new DOMException('aborted', 'AbortError')), { once: true });
        return held.promise;
      },
    });
    const client = await signedIn(host);
    const changing = rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));
    await until(() => host.count(PASSWORD) === 1, 'change-password POST');

    await client.dispose();
    if (settle === 'late-204') held.resolve(jsonResponse(null, 204, { 'x-csrf-token': 'rotated-1' }));

    const error = await changing;
    assert.equal(error.kind, ErrorKind.Disposed, settle);
    assert.equal(error.operation, 'change_password');
    assert.equal(client.session.state.status, 'disposed');
    assertNoPasswordLeak(host, client, [error]);
  }
});

test('P13 a 401 for a session that a same-player restore replaced in flight keeps the restored session', async () => {
  const held = deferred();
  const host = fakeHost({ [PASSWORD]: () => held.promise });
  const client = await signedIn(host);

  const changing = rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));
  await until(() => host.count(PASSWORD) === 1, 'change-password POST');
  host.session = { environment_id: env, player_id: player, session_id: otherSession };
  const restored = await client.session.restore();
  assert.equal(restored.generation, 2n);
  const states = listen(client);
  held.resolve(textResponse('unauthorized', 401, 'rotated-1'));

  const error = await changing;
  assert.equal(error.kind, ErrorKind.Auth);
  assert.equal(error.status, 401);
  assert.equal(error.operation, 'change_password');
  assert.strictEqual(client.session.state, restored);
  assert.deepEqual(states, []);
  assertNoPasswordLeak(host, client, [error], states);
  await client.dispose();
});

test('P14 an uncertain change-password result marks only sessions of the same player', async () => {
  // Another player restored meanwhile: untouched. The same player restored meanwhile: the server may have
  // revoked that newer session too, so it must be re-checked. Both for a 5xx (catch path) and an unexpected 2xx.
  const replies = [
    [() => textResponse('internal error', 500, 'rotated-1'), 500],
    [() => jsonResponse({ ok: true }, 200, { 'x-csrf-token': 'rotated-1' }), 200],
  ];
  const cases = replies.flatMap((reply) => [[otherPlayer, 'authenticated', ...reply], [player, 'reauthRequired', ...reply]]);
  for (const [restoredPlayer, expected, reply, status] of cases) {
    const held = deferred();
    const host = fakeHost({ [PASSWORD]: () => held.promise });
    const client = await signedIn(host);

    const changing = rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));
    await until(() => host.count(PASSWORD) === 1, 'change-password POST');
    host.session = { environment_id: env, player_id: restoredPlayer, session_id: otherSession };
    const restored = await client.session.restore();
    const states = listen(client);
    held.resolve(reply());

    const error = await changing;
    assert.equal(error.kind, ErrorKind.UnknownOutcome, `${restoredPlayer} ${status}`);
    assert.equal(error.status, status);
    assert.equal(error.deliveryState, 'uncertain');
    assert.equal(error.operation, 'change_password');
    assert.equal(client.session.state.status, expected, `${restoredPlayer} ${status}`);
    if (expected === 'authenticated') {
      assert.strictEqual(client.session.state, restored);
      assert.deepEqual(states, []);
    } else {
      assert.deepEqual(states.map(({ status: name }) => name), ['reauthRequired']);
    }
    assertNoPasswordLeak(host, client, [error], states);
    await client.dispose();
  }
});

test('P15 an uncertain change-password result leaves an in-flight refresh to settle the state', async () => {
  const held = deferred();
  const host = fakeHost({
    [PASSWORD]: () => held.promise,
    [REFRESH]: () => jsonResponse(null, 204, { 'x-csrf-token': 'rotated-2' }),
  });
  const client = await signedIn(host);
  const states = listen(client);

  const changing = rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));
  await until(() => host.count(PASSWORD) === 1, 'change-password POST');
  const refreshing = client.session.refresh();
  assert.equal(client.session.state.status, 'refreshing');
  held.resolve(textResponse('internal error', 500, 'rotated-1'));

  const error = await changing;
  assert.equal(error.kind, ErrorKind.UnknownOutcome);
  assert.equal(error.operation, 'change_password');
  const refreshed = await refreshing;
  assert.equal(refreshed.status, 'authenticated');
  assert.equal(refreshed.playerId, player);
  assert.deepEqual(states.map(({ status }) => status), ['refreshing', 'authenticated']);
  assert.equal(host.count(REFRESH), 1);
  assertNoPasswordLeak(host, client, [error], states);
  await client.dispose();
});

const TICKETS = '/v1/realtime/tickets';

test('P16 a changePassword cancelled while it waits for the origin lock is Cancelled, unsent, session kept', async () => {
  // the realtime ticket request runs in the same origin lane and keeps the session `authenticated` while it holds the lock
  const held = deferred();
  const host = fakeHost({
    [TICKETS]: () => held.promise,
    [PASSWORD]: () => jsonResponse(null, 204, { 'x-csrf-token': 'rotated-2' }),
  });
  const client = await signedIn(host, { realtime: realtimeOptions });
  const before = client.session.state;
  const states = listen(client);

  const connecting = client.realtime.connect().catch(() => undefined);
  await until(() => host.count(TICKETS) === 1, 'ticket POST');
  const abort = new AbortController();
  const changing = rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }, { signal: abort.signal }));
  abort.abort();
  held.resolve(jsonResponse({ ticket: 'one-use-ticket' }, 200, { 'x-csrf-token': 'rotated-1' }));

  const error = await changing;
  assert.equal(error.kind, ErrorKind.Cancelled);
  assert.equal(error.deliveryState, null);
  assert.equal(error.operation, 'change_password');
  assert.equal(host.count(PASSWORD), 0);
  assert.strictEqual(client.session.state, before);
  assert.deepEqual(states, []);
  assertNoPasswordLeak(host, client, [error], states);
  await client.dispose();
  await connecting;
});

test('P17 a failed CSRF grant fetch surfaces as is: the password was never sent, session kept', async () => {
  const host = fakeHost({ [CSRF]: () => textResponse('internal error', 500) });
  const client = await signedIn(host);
  const before = client.session.state;
  const states = listen(client);

  const error = await rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));

  assert.equal(error.kind, ErrorKind.Http);
  assert.equal(error.status, 500);
  assert.equal(error.deliveryState, null);
  assert.equal(error.operation, 'change_password');
  assert.equal(host.count(CSRF), 1);
  assert.equal(host.count(PASSWORD), 0);
  assert.strictEqual(client.session.state, before);
  assert.deepEqual(states, []);
  assertNoPasswordLeak(host, client, [error], states);
  await client.dispose();
});

const profiled = (extra) => ({ environment_id: env, player_id: player, session_id: session, is_guest: false, displayName: undefined, ...extra });

test('P18 a successful changePassword forgets displayName and email; the next session of the player starts without them', async () => {
  const host = fakeHost({
    [PASSWORD]: () => jsonResponse(null, 204, { 'x-csrf-token': 'rotated-1' }),
    [SIGN_IN]: () => jsonResponse({ player: { id: player } }, 200, { 'x-csrf-token': 'rotated-2' }),
  });
  host.session = profiled({ displayName: 'Ada', email: 'ada@example.test' });
  const client = await signedIn(host);
  assert.equal(client.session.state.email, 'ada@example.test');
  const states = listen(client);

  const result = await client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT });

  assert.deepEqual(result, { status: 'signedOut' });
  assert.deepEqual(states, [{ status: 'signedOut' }]);
  host.session = { environment_id: env, player_id: player, session_id: otherSession };
  const again = await client.session.signInEmail({ email: 'ada@example.test', password: NEXT });
  assert.equal(again.playerId, player);
  assert.ok(!('displayName' in again), 'the display name of the ended session is not resurrected');
  assert.ok(!('email' in again), 'the email of the ended session is not resurrected');
  await client.dispose();
});

test('C3 a refresh started during a password change ends with ScopeChanged and the session stays signedOut', async () => {
  const held = deferred();
  const host = fakeHost({
    [PASSWORD]: () => held.promise,
    [REFRESH]: () => textResponse('unauthorized', 401, 'rotated-3'),
  });
  const client = await signedIn(host);

  const changing = client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT });
  await until(() => host.count(PASSWORD) === 1, 'change-password POST');
  const refreshing = rejection(client.session.refresh());
  assert.equal(client.session.state.status, 'refreshing');
  held.resolve(jsonResponse(null, 204, { 'x-csrf-token': 'rotated-1' }));

  assert.deepEqual(await changing, { status: 'signedOut' });
  const error = await refreshing;
  assert.equal(error.kind, ErrorKind.ScopeChanged);
  assert.equal(client.session.state.status, 'signedOut');
  await client.dispose();
});

test('C4 changePassword waiting for the origin lock is not sent once another player owns the session', async () => {
  const held = deferred();
  const host = fakeHost({
    [TICKETS]: () => held.promise,
    [PASSWORD]: () => jsonResponse(null, 204, { 'x-csrf-token': 'rotated-2' }),
  });
  const client = await signedIn(host, { realtime: realtimeOptions });

  const connecting = client.realtime.connect().catch(() => undefined);
  await until(() => host.count(TICKETS) === 1, 'ticket POST');
  const changing = rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));
  host.session = { environment_id: env, player_id: otherPlayer, session_id: otherSession };
  await client.session.restore();
  held.resolve(jsonResponse({ ticket: 'one-use-ticket' }, 200, { 'x-csrf-token': 'rotated-1' }));

  const error = await changing;
  assert.equal(error.kind, ErrorKind.ScopeChanged);
  assert.equal(error.operation, 'change_password');
  assert.equal(host.count(PASSWORD), 0);
  assert.equal(client.session.state.playerId, otherPlayer);
  await client.dispose();
  await connecting;
});

test('C5 the scope is re-checked after a CSRF grant is issued inside the lock', async () => {
  const grant = deferred();
  const host = fakeHost({
    [CSRF]: () => grant.promise,
    [PASSWORD]: () => jsonResponse(null, 204, { 'x-csrf-token': 'rotated-1' }),
  });
  const client = await signedIn(host);

  const changing = rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));
  await until(() => host.count(CSRF) === 1, 'CSRF grant');
  host.session = { environment_id: env, player_id: otherPlayer, session_id: otherSession };
  await client.session.restore();
  grant.resolve(jsonResponse({ token: 'grant-1' }, 200, { 'x-csrf-token': 'grant-1' }));

  const error = await changing;
  assert.equal(error.kind, ErrorKind.ScopeChanged);
  assert.equal(host.count(PASSWORD), 0);
  assert.equal(client.session.state.playerId, otherPlayer);
  await client.dispose();
});

class RecordingBroadcastChannel {
  static channels = [];
  static messages = [];
  constructor(name) { this.name = name; this.closed = false; this.onmessage = null; RecordingBroadcastChannel.channels.push(this); }
  postMessage(data) {
    if (this.closed) throw new Error('closed channel');
    RecordingBroadcastChannel.messages.push(data);
  }
  close() { this.closed = true; }
}

test('S2 the CSRF channel only ever carries CSRF tokens during password changes', async () => {
  const original = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = RecordingBroadcastChannel;
  RecordingBroadcastChannel.channels = [];
  RecordingBroadcastChannel.messages = [];
  try {
    const rejected = fakeHost({ [PASSWORD]: () => textResponse('permission denied', 403, 'rotated-1') });
    const first = await signedIn(rejected, { csrf: { channel: true } });
    await rejection(first.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));
    await first.dispose();

    const accepted = fakeHost({ [PASSWORD]: () => jsonResponse(null, 204, { 'x-csrf-token': 'rotated-2' }) });
    const second = await signedIn(accepted, { csrf: { channel: true } });
    await second.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT });
    await second.dispose();

    assert.deepEqual(RecordingBroadcastChannel.messages, ['grant-1', 'rotated-1', 'grant-1', 'rotated-2']);
  } finally {
    globalThis.BroadcastChannel = original;
  }
});

test('T1 existing mutations still retry a 403 even when it carries a rotated token (the strict policy is opt-in)', async () => {
  let refreshCalls = 0;
  const host = fakeHost({
    [REFRESH]: () => {
      refreshCalls++;
      return refreshCalls === 1 ? textResponse('permission denied', 403, 'rotated-1') : jsonResponse(null, 204, { 'x-csrf-token': 'rotated-2' });
    },
  });
  const client = await signedIn(host);

  const state = await client.session.refresh();

  assert.equal(state.status, 'authenticated');
  assert.equal(refreshCalls, 2);
  assert.equal(host.count(CSRF), 2);
  await client.dispose();
});

// ─── Password reset (forgot / reset) ───────────────────────────────────────

test('F1 requestPasswordReset posts the e-mail through the CSRF lane, accepts the empty 200 and changes no state', async () => {
  const host = fakeHost({ [FORGOT]: () => emptyOk('rotated-1') });
  const client = newClient(host);
  const states = listen(client);

  const result = await client.session.requestPasswordReset({ email: 'player@example.test' });

  assert.equal(result, undefined);
  const post = host.last(FORGOT);
  assert.equal(post.method, 'POST');
  assert.equal(post.options.credentials, 'include');
  assert.equal(post.headers.get('x-crx-env'), env);
  assert.equal(post.headers.get('x-csrf-token'), 'grant-1');
  assert.deepEqual(JSON.parse(post.body), { email: 'player@example.test' });
  assert.equal(host.count(FORGOT), 1);
  assert.equal(host.count(SESSION), 0);
  assert.equal(client.session.state.status, 'signedOut');
  assert.deepEqual(states, []);
  await client.dispose();
});

test('F2 the recovery endpoints accept an empty 200 in every shape the transport produces, a JSON 200 and a 204, but not a text body', async () => {
  const shapes = [
    () => emptyOk(),
    () => new Response('', { status: 200, headers: { 'content-length': '0' } }),
    () => jsonResponse({}, 200),
    () => jsonResponse(null, 204),
  ];
  for (const respond of shapes) {
    const host = fakeHost({ [FORGOT]: respond });
    const client = newClient(host);
    assert.equal(await client.session.requestPasswordReset({ email: 'player@example.test' }), undefined);
    await client.dispose();
  }
  const text = fakeHost({ [FORGOT]: () => textResponse('sent', 200, 'rotated-1') });
  const client = newClient(text);
  const error = await rejection(client.session.requestPasswordReset({ email: 'player@example.test' }));
  assert.equal(error.kind, ErrorKind.Contract);
  assert.equal(error.operation, 'forgot_password');
  await client.dispose();
});

test('F3 requestPasswordReset maps 429/5xx to Http, a CSRF-accepted 403 to Auth once, and never changes the session', async () => {
  for (const status of [429, 500, 400]) {
    const host = fakeHost({ [FORGOT]: () => textResponse('rejected', status, 'rotated-1') });
    const client = await signedIn(host);
    const before = client.session.state;
    const error = await rejection(client.session.requestPasswordReset({ email: 'player@example.test' }));
    assert.equal(error.kind, ErrorKind.Http, String(status));
    assert.equal(error.status, status);
    assert.equal(error.operation, 'forgot_password');
    assert.equal(host.count(FORGOT), 1);
    assert.strictEqual(client.session.state, before);
    await client.dispose();
  }
  const rejected = fakeHost({ [FORGOT]: () => textResponse('permission denied', 403, 'rotated-1') });
  const first = newClient(rejected);
  const error = await rejection(first.session.requestPasswordReset({ email: 'player@example.test' }));
  assert.equal(error.kind, ErrorKind.Auth);
  assert.equal(error.status, 403);
  assert.equal(rejected.count(FORGOT), 1, 'the CSRF layer accepted it: an endpoint decision is not re-sent');
  await first.dispose();

  const stale = fakeHost({
    [FORGOT]: sequence(() => textResponse('permission denied', 403), () => emptyOk('rotated-2')),
  });
  const second = newClient(stale);
  await second.session.requestPasswordReset({ email: 'player@example.test' });
  assert.equal(stale.count(FORGOT), 2);
  assert.equal(stale.count(CSRF), 2);
  await second.dispose();
});

test('F4 requestPasswordReset response loss is uncertain and is never re-sent', async () => {
  const host = fakeHost({ [FORGOT]: () => { throw new Error('connection reset'); } });
  const client = newClient(host);
  const error = await rejection(client.session.requestPasswordReset({ email: 'player@example.test' }));
  assert.equal(error.kind, ErrorKind.UnknownOutcome);
  assert.equal(error.deliveryState, 'uncertain');
  assert.equal(error.operation, 'forgot_password');
  assert.equal(host.count(FORGOT), 1);
  assert.equal(client.session.state.status, 'signedOut');
  await client.dispose();
});

test('F5 requestPasswordReset and resetPassword reject bad input locally without any request', async () => {
  const host = fakeHost();
  const client = newClient(host);
  for (const input of [undefined, {}, { email: '' }, { email: 'ab' }, { email: 7 }, { email: 'a\r\n@example.test' }, { email: `${'a'.repeat(319)}@b` }]) {
    const forgot = await rejection(client.session.requestPasswordReset(input));
    assert.equal(forgot.kind, ErrorKind.Contract, JSON.stringify(input));
    assert.equal(forgot.operation, 'forgot_password');
  }
  for (const input of [
    undefined,
    {},
    { token: RESET_TOKEN },
    { newPassword: NEXT },
    { token: '', newPassword: NEXT },
    { token: 'a b', newPassword: NEXT },
    { token: 'a%2Fb', newPassword: NEXT },
    { token: 'x'.repeat(513), newPassword: NEXT },
    { token: 7, newPassword: NEXT },
    { token: RESET_TOKEN, newPassword: '' },
    { token: RESET_TOKEN, newPassword: 'x'.repeat(1025) },
    { token: RESET_TOKEN, newPassword: 'a\nb' },
    { token: RESET_TOKEN, newPassword: 7 },
    { token: RESET_TOKEN, new_password: NEXT },
  ]) {
    const error = await rejection(client.session.resetPassword(input));
    assert.equal(error.kind, ErrorKind.Contract, JSON.stringify(input));
    assert.equal(error.status, null);
    assert.equal(error.operation, 'reset_password');
  }
  assert.equal(host.requests.length, 0);
  assertNoLeak(host, client, [NEXT, RESET_TOKEN], []);
  await client.dispose();
});

test('F6 resetPassword posts the token and the new password, accepts the empty 200 and leaves the session state alone', async () => {
  const host = fakeHost({ [RESET]: () => emptyOk('rotated-1') });
  const client = await signedIn(host);
  const before = client.session.state;
  const states = listen(client);

  const result = await client.session.resetPassword({ token: RESET_TOKEN, newPassword: NEXT });

  assert.equal(result, undefined);
  const post = host.last(RESET);
  assert.equal(post.method, 'POST');
  assert.equal(post.options.credentials, 'include');
  assert.equal(post.headers.get('x-csrf-token'), 'grant-1');
  assert.deepEqual(JSON.parse(post.body), { token: RESET_TOKEN, new_password: NEXT });
  assert.equal(post.search, '', 'the token travels in the body, never in the URL');
  assert.equal(host.count(RESET), 1);
  assert.strictEqual(client.session.state, before, 'the SDK cannot know whose sessions the server revoked: restore() decides');
  assert.deepEqual(states, []);
  assertNoLeak(host, client, [NEXT, RESET_TOKEN], [RESET], [], states);
  await client.dispose();
});

test('F7 resetPassword maps a rejected token, a policy rejection and a rate limit without retrying a decided request', async () => {
  const rejectedToken = fakeHost({ [RESET]: () => textResponse('permission denied', 403, 'rotated-1') });
  const first = newClient(rejectedToken);
  const tokenError = await rejection(first.session.resetPassword({ token: RESET_TOKEN, newPassword: NEXT }));
  assert.equal(tokenError.kind, ErrorKind.Http);
  assert.equal(tokenError.status, 403);
  assert.equal(tokenError.reason, 'reset_token_rejected');
  assert.equal(tokenError.operation, 'reset_password');
  assert.equal(rejectedToken.count(RESET), 1);
  assertNoLeak(rejectedToken, first, [NEXT, RESET_TOKEN], [RESET], [tokenError]);
  await first.dispose();

  for (const status of [400, 429, 500]) {
    const host = fakeHost({ [RESET]: () => textResponse('rejected', status, 'rotated-1') });
    const client = newClient(host);
    const error = await rejection(client.session.resetPassword({ token: RESET_TOKEN, newPassword: NEXT }));
    assert.equal(error.kind, ErrorKind.Http, String(status));
    assert.equal(error.status, status);
    assert.equal(error.reason, null);
    assert.equal(error.operation, 'reset_password');
    assert.equal(host.count(RESET), 1);
    await client.dispose();
  }

  const stale = fakeHost({
    [RESET]: sequence(() => textResponse('permission denied', 403), () => emptyOk('rotated-2')),
  });
  const second = newClient(stale);
  await second.session.resetPassword({ token: RESET_TOKEN, newPassword: NEXT });
  assert.equal(stale.count(RESET), 2, 'a CSRF rejection without a rotated token is re-sent once with a fresh grant');
  await second.dispose();
});

test('F7b two CSRF rejections without a rotated token surface as Auth 403 and never as a rejected reset token', async () => {
  const host = fakeHost({ [RESET]: () => textResponse('permission denied', 403) });
  const client = newClient(host);
  const error = await rejection(client.session.resetPassword({ token: RESET_TOKEN, newPassword: NEXT }));
  assert.equal(error.kind, ErrorKind.Auth);
  assert.equal(error.status, 403);
  assert.equal(error.reason, null, 'a CSRF-layer refusal says nothing about the token');
  assert.equal(error.operation, 'reset_password');
  assert.equal(host.count(RESET), 2, 'one re-send with a fresh grant, then it stops');
  assert.equal(host.count(CSRF), 2);
  assertNoLeak(host, client, [NEXT, RESET_TOKEN], [RESET], [error]);
  await client.dispose();
});

test('F8 resetPassword response loss is uncertain (the token may be spent) and is never re-sent', async () => {
  const host = fakeHost({ [RESET]: () => { throw new Error('connection reset'); } });
  const client = newClient(host);
  const error = await rejection(client.session.resetPassword({ token: RESET_TOKEN, newPassword: NEXT }));
  assert.equal(error.kind, ErrorKind.UnknownOutcome);
  assert.equal(error.deliveryState, 'uncertain');
  assert.equal(error.operation, 'reset_password');
  assert.equal(host.count(RESET), 1);
  assertNoLeak(host, client, [NEXT, RESET_TOKEN], [RESET], [error]);
  await client.dispose();
});

test('F9 a failed CSRF grant surfaces as is for the recovery endpoints: nothing was sent, no uncertainty', async () => {
  const host = fakeHost({ [CSRF]: () => textResponse('internal error', 500) });
  const client = newClient(host);
  const error = await rejection(client.session.resetPassword({ token: RESET_TOKEN, newPassword: NEXT }));
  assert.equal(error.kind, ErrorKind.Http);
  assert.equal(error.status, 500);
  assert.equal(error.deliveryState, null);
  assert.equal(error.operation, 'reset_password');
  assert.equal(host.count(RESET), 0);
  await client.dispose();
});

test('F10 an aborted signal cancels the recovery calls before any request', async () => {
  const host = fakeHost();
  const client = newClient(host);
  const abort = new AbortController();
  abort.abort();
  const forgot = await rejection(client.session.requestPasswordReset({ email: 'player@example.test' }, { signal: abort.signal }));
  assert.equal(forgot.kind, ErrorKind.Cancelled);
  const reset = await rejection(client.session.resetPassword({ token: RESET_TOKEN, newPassword: NEXT }, { signal: abort.signal }));
  assert.equal(reset.kind, ErrorKind.Cancelled);
  assert.equal(reset.deliveryState, null);
  assert.equal(host.count(FORGOT), 0);
  assert.equal(host.count(RESET), 0);
  await client.dispose();
});

test('F11 a disposed client rejects the recovery calls with Disposed', async () => {
  const host = fakeHost();
  const client = newClient(host);
  await client.dispose();
  assert.equal((await rejection(client.session.requestPasswordReset({ email: 'a@example.test' }))).kind, ErrorKind.Disposed);
  assert.equal((await rejection(client.session.resetPassword({ token: RESET_TOKEN, newPassword: NEXT }))).kind, ErrorKind.Disposed);
  assert.equal(host.requests.length, 0);
});

test('F12 an abort after dispatch is uncertain for the recovery calls too, and they are never re-sent', async () => {
  const cases = [
    ['forgot_password', FORGOT, (client, signal) => client.session.requestPasswordReset({ email: 'player@example.test' }, { signal })],
    ['reset_password', RESET, (client, signal) => client.session.resetPassword({ token: RESET_TOKEN, newPassword: NEXT }, { signal })],
  ];
  for (const [operation, path, call] of cases) {
    const host = fakeHost({ [path]: hangUntilAborted });
    const client = newClient(host);
    const abort = new AbortController();
    const pending = rejection(call(client, abort.signal));
    await until(() => host.count(path) === 1, `${operation} POST`);
    abort.abort();
    const error = await pending;
    assert.equal(error.kind, ErrorKind.UnknownOutcome, operation);
    assert.equal(error.deliveryState, 'uncertain');
    assert.equal(error.operation, operation);
    assert.equal(host.count(path), 1);
    assertNoLeak(host, client, [NEXT, RESET_TOKEN], [path], [error]);
    await client.dispose();
  }
});
