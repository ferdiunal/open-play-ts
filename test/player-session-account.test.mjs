// SPEC-0367: session.rename and session.changePassword over the single CSRF mutation lane.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlayerClient, createPluginBinding } from '../dist/player.js';
import { CrxError, ErrorKind } from '../dist/error.js';

const env = '00000000-0000-0000-0000-000000000001';
const player = '00000000-0000-0000-0000-000000000002';
const session = '00000000-0000-0000-0000-000000000003';
const otherPlayer = '00000000-0000-0000-0000-000000000012';
const otherSession = '00000000-0000-0000-0000-000000000013';
const baseUrl = 'https://api.example.test';
const CURRENT = 'current-secret-1';
const NEXT = 'next-secret-22';
const RENAME = '/v1/auth/session/display-name';
const PASSWORD = '/v1/auth/change-password';
const SESSION = '/v1/auth/session';
const CSRF = '/v1/auth/csrf';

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
    const path = new URL(url).pathname;
    const entry = {
      path,
      url,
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

async function signedIn(host, extra = {}) {
  const client = createPlayerClient({ baseUrl, environmentId: env, fetch: host.fetch, ...extra });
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

/** S1: no error, listener payload, state or non-password request carries either password. */
function assertNoPasswordLeak(host, client, errors = [], states = []) {
  const surfaces = [];
  for (const error of errors) surfaces.push(JSON.stringify(error), String(error), String(error.stack), error.message);
  for (const state of states) surfaces.push(JSON.stringify(state, bigintSafe));
  surfaces.push(JSON.stringify(client.session.state, bigintSafe));
  for (const entry of host.requests) {
    if (entry.path === PASSWORD) continue;
    surfaces.push(entry.url, entry.body ?? '', JSON.stringify(entry.headers ? [...entry.headers.entries()] : []));
  }
  for (const surface of surfaces) {
    assert.equal(surface.includes(CURRENT), false, 'current password leaked');
    assert.equal(surface.includes(NEXT), false, 'new password leaked');
  }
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

// ─── Rename ────────────────────────────────────────────────────────────────

test('R1 rename sends the raw name through the CSRF lane, returns the server name and leaves the session untouched', async () => {
  let rotation = 0;
  const host = fakeHost({
    [RENAME]: () => jsonResponse({ displayName: 'Ada Lovelace' }, 200, { 'x-csrf-token': `rotated-${++rotation}` }),
  });
  const client = await signedIn(host);
  const before = client.session.state;
  const generation = client.generation;
  const states = listen(client);

  const result = await client.session.rename({ displayName: '  Ada   Lovelace ' });

  assert.deepEqual(result, { displayName: 'Ada Lovelace' });
  assert.strictEqual(client.session.state, before);
  assert.equal(client.generation, generation);
  assert.deepEqual(states, []);
  const post = host.last(RENAME);
  assert.equal(post.method, 'POST');
  assert.equal(post.headers.get('x-crx-env'), env);
  assert.equal(post.headers.get('x-csrf-token'), 'grant-1');
  assert.equal(post.headers.get('content-type'), 'application/json');
  assert.equal(post.options.credentials, 'include');
  assert.equal(post.options.redirect, 'error');
  assert.equal(post.options.cache, 'no-store');
  assert.deepEqual(JSON.parse(post.body), { displayName: '  Ada   Lovelace ' });

  await client.session.rename({ displayName: 'Nova' });
  assert.equal(host.last(RENAME).headers.get('x-csrf-token'), 'rotated-1');
  assert.equal(host.count(CSRF), 1);
  assert.strictEqual(client.session.state, before);
  await client.dispose();
});

test('R2 rename retries once with a fresh grant after a CSRF rejection without a rotated token', async () => {
  const host = fakeHost({
    [RENAME]: sequence(
      () => textResponse('permission denied', 403),
      (entry) => {
        assert.equal(entry.headers.get('x-csrf-token'), 'grant-2');
        return jsonResponse({ displayName: 'Nova' }, 200, { 'x-csrf-token': 'rotated-1' });
      },
    ),
  });
  const client = await signedIn(host);

  const result = await client.session.rename({ displayName: 'Nova' });

  assert.deepEqual(result, { displayName: 'Nova' });
  assert.equal(host.count(RENAME), 2);
  assert.equal(host.count(CSRF), 2);
  await client.dispose();
});

test('R3 rename stops after two CSRF rejections', async () => {
  const host = fakeHost({ [RENAME]: () => textResponse('permission denied', 403) });
  const client = await signedIn(host);
  const before = client.session.state;

  const error = await rejection(client.session.rename({ displayName: 'Nova' }));

  assert.equal(error.kind, ErrorKind.Auth);
  assert.equal(error.status, 403);
  assert.equal(error.operation, 'rename');
  assert.equal(host.count(RENAME), 2);
  assert.equal(host.count(CSRF), 2);
  assert.strictEqual(client.session.state, before);
  await client.dispose();
});

test('R4 rename does not retry a 403 that the CSRF layer accepted (rotated token present)', async () => {
  const host = fakeHost({
    [RENAME]: sequence(
      () => textResponse('permission denied', 403, 'rotated-1'),
      () => jsonResponse({ displayName: 'Nova' }, 200, { 'x-csrf-token': 'rotated-2' }),
    ),
  });
  const client = await signedIn(host);
  const before = client.session.state;

  const error = await rejection(client.session.rename({ displayName: 'Nova' }));

  assert.equal(error.kind, ErrorKind.Auth);
  assert.equal(error.status, 403);
  assert.equal(error.operation, 'rename');
  assert.equal(host.count(RENAME), 1);
  assert.equal(host.count(CSRF), 1);
  assert.strictEqual(client.session.state, before);

  await client.session.rename({ displayName: 'Nova' });
  assert.equal(host.last(RENAME).headers.get('x-csrf-token'), 'rotated-1');
  assert.equal(host.count(CSRF), 1);
  await client.dispose();
});

test('R5 rename 401 marks the session reauthRequired exactly once', async () => {
  const host = fakeHost({ [RENAME]: () => textResponse('unauthorized', 401, 'rotated-1') });
  const client = await signedIn(host);
  const states = listen(client);

  const error = await rejection(client.session.rename({ displayName: 'Nova' }));

  assert.equal(error.kind, ErrorKind.Auth);
  assert.equal(error.status, 401);
  assert.equal(error.operation, 'rename');
  assert.equal(client.session.state.status, 'reauthRequired');
  assert.deepEqual(states.map(({ status }) => status), ['reauthRequired']);
  assert.equal(host.count(RENAME), 1);
  await client.dispose();
});

test('R6 rename maps 400/422/429/503 to Http without server text, retry or state change', async () => {
  const cases = [
    [400, 'display_name 2..24 karakter olmalıdır'],
    [422, 'Failed to deserialize the JSON body'],
    [429, 'rate limited'],
    [503, 'service unavailable'],
  ];
  for (const [status, text] of cases) {
    const host = fakeHost({ [RENAME]: () => textResponse(text, status, 'rotated-1') });
    const client = await signedIn(host);
    const before = client.session.state;
    const states = listen(client);

    const error = await rejection(client.session.rename({ displayName: 'Nova' }));

    assert.equal(error.kind, ErrorKind.Http, String(status));
    assert.equal(error.status, status);
    assert.equal(error.code, null);
    assert.equal(error.reason, null);
    assert.equal(error.operation, 'rename');
    assert.equal(error.message.includes(text), false);
    assert.equal(JSON.stringify(error).includes(text), false);
    assert.equal(host.count(RENAME), 1);
    assert.strictEqual(client.session.state, before);
    assert.deepEqual(states, []);
    await client.dispose();
  }
});

test('R7 rename rejects out-of-bounds input locally and sends the boundary values', async () => {
  const host = fakeHost({
    [RENAME]: (entry) => jsonResponse({ displayName: JSON.parse(entry.body).displayName }, 200, { 'x-csrf-token': 'rotated-1' }),
  });
  const client = await signedIn(host);
  const sent = host.requests.length;
  for (const input of [undefined, null, 'Nova', { displayName: 5 }, { displayName: '' }, { displayName: 'x'.repeat(257) }, { displayName: 'A\u0007b' }, { displayName: 'A\u007fb' }]) {
    const error = await rejection(client.session.rename(input));
    assert.equal(error.kind, ErrorKind.Contract, JSON.stringify(input));
    assert.equal(error.status, null);
    assert.equal(error.operation, 'rename');
  }
  assert.equal(host.requests.length, sent);

  const longest = 'x'.repeat(256);
  assert.deepEqual(await client.session.rename({ displayName: longest }), { displayName: longest });
  assert.deepEqual(await client.session.rename({ displayName: 'Ab' }), { displayName: 'Ab' });
  assert.equal(host.count(RENAME), 2);
  await client.dispose();
});

test('R8 rename without an authenticated session fails locally with Auth and no request', async () => {
  const host = fakeHost();
  const client = createPlayerClient({ baseUrl, environmentId: env, fetch: host.fetch });

  const error = await rejection(client.session.rename({ displayName: 'Nova' }));

  assert.equal(error.kind, ErrorKind.Auth);
  assert.equal(error.status, null);
  assert.equal(error.operation, 'rename');
  assert.equal(host.requests.length, 0);
  assert.equal(client.session.state.status, 'signedOut');
  await client.dispose();
});

test('R9 rename response loss is an uncertain outcome and is never resent', async () => {
  const host = fakeHost({ [RENAME]: () => { throw new Error('connection reset'); } });
  const client = await signedIn(host);
  const before = client.session.state;

  const error = await rejection(client.session.rename({ displayName: 'Nova' }));

  assert.equal(error.kind, ErrorKind.UnknownOutcome);
  assert.equal(error.deliveryState, 'uncertain');
  assert.equal(error.operation, 'rename');
  assert.equal(host.count(RENAME), 1);
  assert.strictEqual(client.session.state, before);
  await client.dispose();
});

test('R10 rename rejects a malformed 200 body as a contract failure', async () => {
  const bodies = [
    () => jsonResponse({ displayName: 5 }),
    () => jsonResponse({}),
    () => jsonResponse({ displayName: '' }),
    () => new Response('Nova', { status: 200, headers: { 'content-type': 'text/plain' } }),
  ];
  for (const respond of bodies) {
    const host = fakeHost({ [RENAME]: respond });
    const client = await signedIn(host);
    const before = client.session.state;

    const error = await rejection(client.session.rename({ displayName: 'Nova' }));

    assert.equal(error.kind, ErrorKind.Contract);
    assert.equal(error.operation, 'rename');
    assert.strictEqual(client.session.state, before);
    await client.dispose();
  }
});

test('R11 rename fails with ScopeChanged when another player took the session while it was in flight', async () => {
  const held = deferred();
  const host = fakeHost({ [RENAME]: () => held.promise });
  const client = await signedIn(host);

  const renaming = rejection(client.session.rename({ displayName: 'Nova' }));
  await until(() => host.count(RENAME) === 1, 'rename POST');
  host.session = { environment_id: env, player_id: otherPlayer, session_id: otherSession };
  await client.session.restore();
  held.resolve(jsonResponse({ displayName: 'Nova' }, 200, { 'x-csrf-token': 'rotated-1' }));

  const error = await renaming;
  assert.equal(error.kind, ErrorKind.ScopeChanged);
  assert.equal(error.operation, 'rename');
  assert.equal(client.session.state.status, 'authenticated');
  assert.equal(client.session.state.playerId, otherPlayer);
  await client.dispose();
});

test('R12 rename with an already aborted signal is cancelled before any request', async () => {
  const host = fakeHost();
  const client = await signedIn(host);
  const sent = host.requests.length;
  const abort = new AbortController();
  abort.abort();

  const error = await rejection(client.session.rename({ displayName: 'Nova' }, { signal: abort.signal }));

  assert.equal(error.kind, ErrorKind.Cancelled);
  assert.equal(error.operation, 'rename');
  assert.equal(host.requests.length, sent);
  await client.dispose();
});

// ─── Change password ───────────────────────────────────────────────────────

test('P1 changePassword maps the wire body, ends every session and fences the old scope', async () => {
  const host = fakeHost({
    [PASSWORD]: () => jsonResponse(null, 204, { 'x-csrf-token': 'rotated-1' }),
    '/v1/auth/sign-in/email': () => jsonResponse({ player: { id: player } }, 200, { 'x-csrf-token': 'rotated-2' }),
    '/v1/example/profile': () => jsonResponse({ ok: true }),
  });
  const client = await signedIn(host);
  const plugin = client.plugin(neutralBinding());
  const generation = client.generation;
  const states = listen(client);

  const result = await client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT });

  assert.deepEqual(result, { status: 'signedOut' });
  assert.equal(client.session.state.status, 'signedOut');
  assert.deepEqual(states.map(({ status }) => status), ['signedOut']);
  assert.equal(client.generation, generation + 1n);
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
  assert.equal(host.last('/v1/auth/sign-in/email').headers.get('x-csrf-token'), 'grant-2');
  assertNoPasswordLeak({ requests: host.requests.filter((entry) => entry.path !== '/v1/auth/sign-in/email') }, client, [fenced], states);
  await client.dispose();
});

test('P2 a CSRF-accepted 403 is a rejected current password: sent once, session kept', async () => {
  const host = fakeHost({
    [PASSWORD]: () => textResponse('permission denied', 403, 'rotated-1'),
    [RENAME]: () => jsonResponse({ displayName: 'Nova' }, 200, { 'x-csrf-token': 'rotated-2' }),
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

  await client.session.rename({ displayName: 'Nova' });
  assert.equal(host.last(RENAME).headers.get('x-csrf-token'), 'rotated-1');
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

  const guestHost = fakeHost({ [PASSWORD]: () => textResponse('permission denied', 403, 'rotated-1') });
  guestHost.session = { ...guestHost.session, is_guest: true };
  const guest = await signedIn(guestHost);
  const guestError = await rejection(guest.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));
  assert.equal(guestError.kind, ErrorKind.Http);
  assert.equal(guestError.reason, 'current_password_rejected');
  assert.equal(guestHost.count(PASSWORD), 1);
  assert.equal(guest.session.state.status, 'authenticated');
  await guest.dispose();
});

test('P11 changePassword without a session or with an aborted signal sends nothing', async () => {
  const host = fakeHost();
  const client = createPlayerClient({ baseUrl, environmentId: env, fetch: host.fetch });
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

// ─── Origin lock ordering ──────────────────────────────────────────────────

test('C1 changePassword waits for an in-flight rename and reuses its rotated token', async () => {
  const held = deferred();
  const host = fakeHost({
    [RENAME]: () => held.promise,
    [PASSWORD]: () => jsonResponse(null, 204, { 'x-csrf-token': 'rotated-2' }),
  });
  const client = await signedIn(host);

  const renaming = client.session.rename({ displayName: 'Nova' });
  await until(() => host.count(RENAME) === 1, 'rename POST');
  const changing = client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT });
  await tick();
  await tick();
  assert.equal(host.count(PASSWORD), 0, 'change-password must wait for the origin lock');

  held.resolve(jsonResponse({ displayName: 'Nova' }, 200, { 'x-csrf-token': 'rotated-1' }));
  assert.deepEqual(await renaming, { displayName: 'Nova' });
  assert.deepEqual(await changing, { status: 'signedOut' });
  assert.equal(host.last(PASSWORD).headers.get('x-csrf-token'), 'rotated-1');
  assert.equal(host.count(CSRF), 1);
  await client.dispose();
});

test('C2 a rename queued behind a successful password change is never sent', async () => {
  const held = deferred();
  const host = fakeHost({
    [PASSWORD]: () => held.promise,
    [RENAME]: () => jsonResponse({ displayName: 'Nova' }, 200, { 'x-csrf-token': 'rotated-2' }),
  });
  const client = await signedIn(host);

  const changing = client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT });
  await until(() => host.count(PASSWORD) === 1, 'change-password POST');
  const renaming = rejection(client.session.rename({ displayName: 'Nova' }));
  held.resolve(jsonResponse(null, 204, { 'x-csrf-token': 'rotated-1' }));

  assert.deepEqual(await changing, { status: 'signedOut' });
  const error = await renaming;
  assert.equal(error.kind, ErrorKind.ScopeChanged);
  assert.equal(error.operation, 'rename');
  assert.equal(host.count(RENAME), 0);
  assert.equal(client.session.state.status, 'signedOut');
  await client.dispose();
});

test('C3 a refresh started during a password change ends with ScopeChanged and the session stays signedOut', async () => {
  const held = deferred();
  const host = fakeHost({
    [PASSWORD]: () => held.promise,
    '/v1/auth/refresh': () => textResponse('unauthorized', 401, 'rotated-3'),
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
    [RENAME]: () => held.promise,
    [PASSWORD]: () => jsonResponse(null, 204, { 'x-csrf-token': 'rotated-2' }),
  });
  const client = await signedIn(host);

  const renaming = rejection(client.session.rename({ displayName: 'Nova' }));
  await until(() => host.count(RENAME) === 1, 'rename POST');
  const changing = rejection(client.session.changePassword({ currentPassword: CURRENT, newPassword: NEXT }));
  host.session = { environment_id: env, player_id: otherPlayer, session_id: otherSession };
  await client.session.restore();
  held.resolve(jsonResponse({ displayName: 'Nova' }, 200, { 'x-csrf-token': 'rotated-1' }));

  assert.equal((await renaming).kind, ErrorKind.ScopeChanged);
  const error = await changing;
  assert.equal(error.kind, ErrorKind.ScopeChanged);
  assert.equal(error.operation, 'change_password');
  assert.equal(host.count(PASSWORD), 0);
  assert.equal(client.session.state.playerId, otherPlayer);
  await client.dispose();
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

// ─── Secrets and regression ────────────────────────────────────────────────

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

test('T1 existing mutations still retry a 403 even when it carries a rotated token (policy is opt-in)', async () => {
  let refreshCalls = 0;
  const host = fakeHost({
    '/v1/auth/refresh': () => {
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
