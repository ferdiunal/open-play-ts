import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlayerClient } from '../dist/player.js';
import { createPluginBinding } from '../dist/plugin.js';
import { MAX_REALTIME_BUFFER_BYTES, MAX_REALTIME_PENDING_INPUTS, RealtimeClient, RealtimeAckStatus, RealtimeClientErrorCode } from '../dist/realtime.js';
import { CrxError, ErrorKind } from '../dist/error.js';
import { createBrowserAdapter } from '../dist/browser.js';
import { fakeSessionStorage, withSessionStorage } from './fake-session-storage.mjs';

const env = '00000000-0000-0000-0000-000000000001';
const player = '00000000-0000-0000-0000-000000000002';
const session = '00000000-0000-0000-0000-000000000003';
const connection = '00000000-0000-0000-0000-000000000004';
const scene = '00000000-0000-0000-0000-000000000005';
const subscription = '00000000-0000-0000-0000-000000000006';
const subscription2 = '00000000-0000-0000-0000-000000000007';
const subscription3 = '00000000-0000-0000-0000-000000000008';
const connection2 = '00000000-0000-0000-0000-000000000009';
const cursor = '00000000-0000-0000-0000-00000000000a';
const event1 = '00000000-0000-0000-0000-00000000000b';
const event2 = '00000000-0000-0000-0000-00000000000c';
const event3 = '00000000-0000-0000-0000-00000000000d';
const hash = 'a'.repeat(64);

function artifact({ includeState = true, inputMaxBytes = 4096, event = false, inputLimits = {} } = {}) {
  const drive = {
    moduleId: 'arena.drive',
    input: { messageType: 'arena.drive.input', schema: 'Input', schemaVersion: 1, delivery: 'strict_input', maxBytes: inputMaxBytes, ...inputLimits },
    ...(includeState ? { state: { messageType: 'arena.drive.state', schema: 'State', schemaVersion: 1, delivery: 'latest_state', maxBytes: 65536 } } : {}),
    events: event ? { changed: { messageType: 'arena.drive.changed', schema: 'State', schemaVersion: 1, delivery: 'latest_state', maxBytes: 4096 } } : (!includeState ? { changed: { messageType: 'arena.drive.changed', schema: 'State', schemaVersion: 1, delivery: 'best_effort_signal', maxBytes: 4096 } } : {}),
    signals: { horn: { messageType: 'arena.drive.horn', schema: 'Text', schemaVersion: 1, delivery: 'best_effort_signal', maxBytes: 4096 } },
    authorityMode: includeState ? 'server_authoritative' : 'client_cosmetic',
    deliveryClass: includeState ? 'ephemeral_snapshot' : 'ephemeral_signal',
    interestPolicy: 'authorized_scene',
    stateTtlMs: 30000,
    sequencePolicy: 'strict',
  };
  return {
    pluginId: 'arena', version: 1, schemaSha256: hash, protocolVersion: 1,
    codecProfile: 'plugin-v1-decimal-int64',
    schemas: {
      Input: { type: 'object', properties: { x: { type: 'integer', format: 'uint32', minimum: 0, maximum: 4294967295 } }, required: ['x'], additionalProperties: false },
      State: { type: 'object', properties: { value: { type: 'integer', format: 'int64', minimum: '0', maximum: '9223372036854775807' } }, required: ['value'], additionalProperties: false },
      Text: { type: 'string', minLength: 1, maxLength: 4096 },
    },
    modules: { drive },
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
    this.closeCode = code;
    this.closeReason = reason;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

/** Browsers accept only 1000 and 3000-4999 from `WebSocket.close()`. */
function browserCloseCode(code) { return code === 1000 || (code >= 3000 && code <= 4999); }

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

function realtimeOptions(current, fetch, extra = {}) {
  return {
    baseUrl: 'https://api.example.test', environmentId: env, fetch,
    getSession: () => current.value,
    webSocket: (url, protocols) => new FakeWebSocket(url, protocols),
    heartbeatMs: 60_000,
    ...extra,
  };
}

async function openRealtime(realtime, ready = {}) {
  const connecting = realtime.connect();
  await tick();
  const socket = FakeWebSocket.instances.at(-1);
  assert.ok(socket);
  socket.open();
  assert.deepEqual(socket.sent[0], { type: 'Authenticate', protocolVersion: 1, ticket: 'one-use-ticket' });
  socket.receive({ type: 'Ready', protocolVersion: 1, connectionId: ready.connectionId ?? connection, playerId: player, sessionEpoch: ready.sessionEpoch ?? '7', authorityGeneration: ready.authorityGeneration ?? '3' });
  await connecting;
  return socket;
}

async function joinRealtime(realtime, binding, socket, target = { sceneId: scene }, subscriptionId = subscription) {
  const joining = realtime.join(binding.modules.drive, target);
  const frame = socket.sent.at(-1);
  assert.equal(frame.type, 'Join');
  socket.receive({ type: 'Joined', requestId: frame.requestId, subscriptionId, target: { kind: 'Scene', sceneId: target.sceneId ?? scene } });
  return joining;
}

async function beginAutomaticRecovery(realtime, socket, clock) {
  socket.close(1006, 'network lost');
  assert.equal(realtime.state.status, 'backoff');
  clock.advance(1000);
  await tick();
  await tick();
  const reconnected = FakeWebSocket.instances.at(-1);
  assert.ok(reconnected);
  reconnected.open();
  reconnected.receive({ type: 'Ready', protocolVersion: 1, connectionId: connection2, playerId: player, sessionEpoch: '8', authorityGeneration: '3' });
  await tick();
  await tick();
  const joinFrame = reconnected.sent.at(-1);
  assert.equal(joinFrame.type, 'Join');
  return { reconnected, joinFrame };
}

function commandBinding() {
  return createPluginBinding({
    ...artifact(),
    commands: {
      complete: {
        name: 'complete', kind: 'command', path: '/v1/arena/complete', resultPath: '/v1/arena/complete/result', method: 'POST',
        requestSchema: 'Input', responseSchema: 'State', schemaVersion: 1,
        retry: 'same-key-command', journal: 'reference', access: 'player',
        requestMessageType: 'arena.command.complete.request',
        responseMessageType: 'arena.command.complete.response',
        idempotencyRequired: true, receiptRetentionSeconds: 86400,
      },
    },
  });
}

/** `startOAuth`'ın yazdığı bağ kaydını taklit eden hazır `sessionStorage` (G10). */
function pendingOAuth(provider, state, intent = 'signin') {
  const storage = fakeSessionStorage();
  storage.map.set('crx-oauth-pending:v1', JSON.stringify({ state, provider, intent, startedAt: Date.now() }));
  return storage;
}

function jsonResponse(value, status = 200, headers = {}) {
  return new Response(value === null ? null : JSON.stringify(value), {
    status,
    headers: value === null ? headers : { 'content-type': 'application/json', ...headers },
  });
}

test('player cookie lifecycle sends environment/CSRF and keeps auth response tokens private', async () => {
  const requests = [];
  const fetch = async (url, options) => {
    const path = new URL(url).pathname;
    requests.push({ path, options });
    if (path === '/v1/auth/csrf') return jsonResponse({ token: 'csrf-1' }, 200, { 'x-csrf-token': 'csrf-1' });
    if (path === '/v1/auth/sign-in/email') return jsonResponse({ player: { id: player }, tokens: { session_token: 'session-secret', refresh_token: 'refresh-secret', access_token: 'jwt-secret' } }, 200, { 'x-csrf-token': 'csrf-2' });
    if (path === '/v1/auth/session') return jsonResponse({ environment_id: env, player_id: player, session_id: session });
    if (path === '/v1/auth/logout') return jsonResponse(null, 204);
    throw new Error('unexpected path');
  };
  const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch });
  const authenticated = await client.session.signInEmail({ email: 'player@example.test', password: 'not-for-logs' });
  assert.equal(authenticated.playerId, player);
  assert.equal(authenticated.generation, 1n);
  assert.ok(!JSON.stringify(client.session.state, (_key, value) => typeof value === 'bigint' ? value.toString() : value).includes('secret'));
  const mutation = requests.find(({ path }) => path === '/v1/auth/sign-in/email');
  assert.equal(mutation.options.credentials, 'include');
  assert.equal(mutation.options.headers.get('x-crx-env'), env);
  assert.equal(mutation.options.headers.get('x-csrf-token'), 'csrf-1');
  assert.equal(mutation.options.headers.get('authorization'), null);
  await client.session.logout();
  assert.equal(client.session.state.status, 'signedOut');
  await client.dispose();
});

test('guest bootstrap generates an ephemeral CSPRNG token and promotes only the cookie session', async () => {
  const requests = [];
  const fetch = async (url, options) => {
    const path = new URL(url).pathname;
    requests.push({ path, options });
    if (path === '/v1/auth/csrf') return jsonResponse({ token: 'csrf-guest' }, 200, { 'x-csrf-token': 'csrf-guest' });
    if (path === '/v1/auth/sign-in/guest') {
      const body = JSON.parse(options.body);
      assert.match(body.bootstrap_token, /^[0-9a-f]{64}$/);
      assert.equal(options.credentials, 'include');
      assert.equal(options.headers.get('x-crx-env'), env);
      assert.equal(options.headers.get('x-csrf-token'), 'csrf-guest');
      return jsonResponse({ player: { id: player }, tokens: { session_token: 'secret-session', refresh_token: 'secret-refresh', access_token: 'secret-access' } });
    }
    if (path === '/v1/auth/session') return jsonResponse({ environment_id: env, player_id: player, session_id: session, is_guest: true });
    throw new Error('unexpected path');
  };
  const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch });

  const authenticated = await client.session.signInGuest();

  assert.equal(authenticated.playerId, player);
  assert.equal(authenticated.isGuest, true);
  const serializedState = JSON.stringify(client.session.state, (_key, value) => typeof value === 'bigint' ? value.toString() : value);
  assert.equal(serializedState.includes('bootstrap_token'), false);
  assert.equal(serializedState.includes('secret-'), false);
  assert.equal(requests.filter(({ path }) => path === '/v1/auth/sign-in/guest').length, 1);
  await client.dispose();
});

test('guest upgrade preserves PlayerId and uses the typed email upgrade contract', async () => {
  const requests = [];
  const fetch = async (url, options) => {
    const path = new URL(url).pathname;
    requests.push({ path, options });
    if (path === '/v1/auth/csrf') return jsonResponse({ token: 'csrf-upgrade' }, 200, { 'x-csrf-token': 'csrf-upgrade' });
    if (path === '/v1/auth/sign-in/guest') return jsonResponse({ player: { id: player }, tokens: {} });
    if (path === '/v1/auth/guest/upgrade/email') {
      assert.deepEqual(JSON.parse(options.body), {
        email: 'driver@example.test', password: 'password-not-for-logs', display_name: 'Driver',
      });
      return jsonResponse({ player: { id: player }, tokens: {} });
    }
    if (path === '/v1/auth/session') {
      const upgraded = requests.some(({ path: requestPath }) => requestPath === '/v1/auth/guest/upgrade/email');
      return jsonResponse({ environment_id: env, player_id: player, session_id: session, is_guest: !upgraded });
    }
    throw new Error('unexpected path');
  };
  const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch });

  const guest = await client.session.signInGuest();
  const upgraded = await client.session.upgradeGuest({ email: 'driver@example.test', password: 'password-not-for-logs', displayName: 'Driver' });

  assert.equal(guest.playerId, player);
  assert.equal(upgraded.playerId, player);
  assert.equal(upgraded.isGuest, false);
  assert.equal(requests.filter(({ path }) => path === '/v1/auth/guest/upgrade/email').length, 1);
  await client.dispose();
});

test('guest bootstrap response loss probes session once and never blind-retries the bootstrap mutation', async () => {
  let bootstrapCalls = 0;
  let sessionCalls = 0;
  const fetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/v1/auth/csrf') return jsonResponse({ token: 'csrf-uncertain' }, 200, { 'x-csrf-token': 'csrf-uncertain' });
    if (path === '/v1/auth/sign-in/guest') { bootstrapCalls++; throw new Error('response lost'); }
    if (path === '/v1/auth/session') {
      sessionCalls++;
      return jsonResponse({ environment_id: env, player_id: player, session_id: session, is_guest: true });
    }
    throw new Error('unexpected path');
  };
  const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch });

  const authenticated = await client.session.signInGuest();

  assert.equal(authenticated.playerId, player);
  assert.equal(bootstrapCalls, 1);
  assert.equal(sessionCalls, 1);
  await client.dispose();
});

test('plugin mutation recovers a rotated CSRF grant lost with an uncertain command response', async () => {
  let expectedCsrf = 'csrf-1';
  let csrfIssues = 0;
  let firstCommandLost = false;
  const requests = [];
  const fetch = async (url, options) => {
    const path = new URL(url).pathname;
    requests.push({ path, options });
    if (path === '/v1/auth/csrf') {
      csrfIssues += 1;
      const token = `csrf-reissued-${csrfIssues}`;
      expectedCsrf = token;
      return jsonResponse({ token }, 200, { 'x-csrf-token': token });
    }
    if (path === '/v1/auth/session') {
      return jsonResponse({ environment_id: env, player_id: player, session_id: session });
    }
    if (path === '/v1/arena/complete/result') {
      return jsonResponse({ value: '42' });
    }
    if (path === '/v1/arena/complete') {
      const token = options.headers.get('x-csrf-token');
      if (token !== expectedCsrf) return jsonResponse({ code: 'permission_denied' }, 403);
      if (!firstCommandLost) {
        firstCommandLost = true;
        expectedCsrf = 'csrf-rotated-with-lost-response';
        throw new Error('response lost after server-side commit');
      }
      expectedCsrf = 'csrf-final';
      return jsonResponse({ value: '42' }, 200, { 'x-csrf-token': 'csrf-final' });
    }
    throw new Error(`unexpected path: ${path}`);
  };
  const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch });
  await client.session.restore();
  const bound = client.plugin(commandBinding());
  const lost = await bound.commands.complete.prepare({ x: 1 }, { idempotencyKey: 'lost-csrf-command' });
  await assert.rejects(lost.send(), error => error instanceof CrxError && error.kind === ErrorKind.Network && lost.state === 'uncertain');
  assert.equal((await lost.resume()).value, 42n);

  const next = await bound.commands.complete.prepare({ x: 2 }, { idempotencyKey: 'next-command' });
  assert.equal((await next.send()).value, 42n);
  assert.equal(requests.filter(({ path }) => path === '/v1/auth/csrf').length, 2);
  assert.deepEqual(
    requests.filter(({ path }) => path === '/v1/arena/complete').map(({ options }) => options.headers.get('x-csrf-token')),
    ['csrf-reissued-1', 'csrf-reissued-1', 'csrf-reissued-2'],
  );
  await client.dispose();
});

test('realtime ticket refreshes CSRF once after a prior dropped mutation response', async () => {
  FakeWebSocket.instances.length = 0;
  let expectedCsrf = 'csrf-initial';
  let csrfIssues = 0;
  let commandLost = false;
  const ticketTokens = [];
  const fetch = async (url, options) => {
    const path = new URL(url).pathname;
    if (path === '/v1/auth/csrf') {
      csrfIssues += 1;
      const token = csrfIssues === 1 ? 'csrf-initial' : 'csrf-refresh';
      expectedCsrf = token;
      return jsonResponse({ token }, 200, { 'x-csrf-token': token });
    }
    if (path === '/v1/auth/session') return jsonResponse({ environment_id: env, player_id: player, session_id: session });
    if (path === '/v1/arena/complete') {
      assert.equal(options.headers.get('x-csrf-token'), expectedCsrf);
      if (!commandLost) {
        commandLost = true;
        expectedCsrf = 'csrf-refresh';
        throw new Error('response lost after server-side commit');
      }
      return jsonResponse({ value: '42' });
    }
    if (path === '/v1/realtime/tickets') {
      const token = options.headers.get('x-csrf-token');
      ticketTokens.push(token);
      if (token !== expectedCsrf) return jsonResponse({ code: 'permission_denied' }, 403);
      return jsonResponse({ ticket: 'one-use-ticket' });
    }
    throw new Error(`unexpected path: ${path}`);
  };
  const client = createPlayerClient({
    baseUrl: 'https://api.example.test',
    environmentId: env,
    fetch,
    realtime: { webSocket: (url, protocols) => new FakeWebSocket(url, protocols), autoReconnect: false, heartbeatMs: 60_000 },
  });
  await client.session.restore();
  const bound = client.plugin(commandBinding());
  const lost = await bound.commands.complete.prepare({ x: 1 }, { idempotencyKey: 'realtime-csrf-loss' });
  await assert.rejects(lost.send(), error => error instanceof CrxError && error.kind === ErrorKind.Network && lost.state === 'uncertain');

  const connecting = client.realtime.connect();
  const outcome = connecting.then(() => ({ ok: true }), error => ({ ok: false, error }));
  await tick();
  const socket = FakeWebSocket.instances.at(-1);
  assert.ok(socket);
  socket.open();
  assert.deepEqual(socket.sent[0], { type: 'Authenticate', protocolVersion: 1, ticket: 'one-use-ticket' });
  socket.receive({ type: 'Ready', protocolVersion: 1, connectionId: connection, playerId: player, sessionEpoch: '7', authorityGeneration: '3' });
  const result = await outcome;
  assert.equal(result.ok, true);
  assert.equal(csrfIssues, 2);
  assert.deepEqual(ticketTokens, ['csrf-initial', 'csrf-refresh']);
  await client.dispose();
});

test('Google OAuth convenience uses the typed provider path and validates the callback result', async () => {
  const requests = [];
  const fetch = async (url, options) => {
    const path = new URL(url).pathname;
    requests.push({ path, options });
    if (path === '/v1/auth/csrf') return jsonResponse({ token: 'csrf-google' }, 200, { 'x-csrf-token': 'csrf-google' });
    if (path === '/v1/auth/sign-in/oauth/google') {
      return jsonResponse({
        url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=public-client&state=backend-state',
        state: 'backend-state',
      });
    }
    throw new Error('unexpected path');
  };
  const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch });
  const storage = fakeSessionStorage();

  const result = await withSessionStorage(storage, () => client.session.startGoogleOAuth('https://game.example.test/auth/callback'));

  assert.equal(storage.map.size, 1, 'start binds the state to this browser (G10)');
  assert.equal(JSON.parse([...storage.map.values()][0]).state, 'backend-state');
  assert.deepEqual(result, {
    url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=public-client&state=backend-state',
    state: 'backend-state',
  });
  const oauth = requests.find(({ path }) => path === '/v1/auth/sign-in/oauth/google');
  assert.ok(oauth);
  assert.equal(oauth.options.method, 'POST');
  assert.equal(oauth.options.credentials, 'include');
  assert.equal(oauth.options.headers.get('x-csrf-token'), 'csrf-google');
  assert.deepEqual(JSON.parse(oauth.options.body), { callback_url: 'https://game.example.test/auth/callback' });
  await client.dispose();
});

test('OAuth callback ignores token-shaped response bodies and promotes only the validated session probe', async () => {
  const requests = [];
  const fetch = async (url, options) => {
    const parsed = new URL(url);
    requests.push({ parsed, options });
    if (parsed.pathname === '/v1/auth/callback/google') {
      assert.equal(parsed.searchParams.get('code'), 'code/with+reserved');
      assert.equal(parsed.searchParams.get('state'), 'state.with/nonce');
      assert.equal(options.method, 'GET');
      assert.equal(options.credentials, 'include');
      assert.equal(options.headers.get('x-crx-env'), env);
      assert.equal(options.headers.get('x-csrf-token'), null);
      return jsonResponse({ access_token: 'secret-access', refresh_token: 'secret-refresh', session: 'secret-session' });
    }
    if (parsed.pathname === '/v1/auth/session') {
      return jsonResponse({ environment_id: env, player_id: player, session_id: session, is_guest: false });
    }
    throw new Error('unexpected path');
  };
  const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch });

  const authenticated = await withSessionStorage(pendingOAuth('google', 'state.with/nonce'), () => client.session.completeGoogleOAuth('code/with+reserved', 'state.with/nonce'));

  assert.equal(authenticated.playerId, player);
  assert.equal(authenticated.isGuest, false);
  assert.equal(requests.filter(({ parsed }) => parsed.pathname === '/v1/auth/callback/google').length, 1);
  assert.equal(requests.filter(({ parsed }) => parsed.pathname === '/v1/auth/session').length, 1);
  assert.ok(!JSON.stringify(client.session.state, (_key, value) => typeof value === 'bigint' ? value.toString() : value).includes('secret'));
  await client.dispose();
});

test('OAuth callback response loss performs one session probe and never resends code/state', async () => {
  let callbackCalls = 0;
  let sessionCalls = 0;
  const fetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/v1/auth/callback/google') { callbackCalls++; throw new Error('callback response lost'); }
    if (path === '/v1/auth/session') { sessionCalls++; return jsonResponse({ environment_id: env, player_id: player, session_id: session }); }
    throw new Error('unexpected path');
  };
  const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch });

  const authenticated = await withSessionStorage(pendingOAuth('google', 'one-use-state'), () => client.session.completeOAuth({ provider: 'google', code: 'one-use-code', state: 'one-use-state' }));

  assert.equal(authenticated.playerId, player);
  assert.equal(callbackCalls, 1);
  assert.equal(sessionCalls, 1);
  await client.dispose();
});

test('player HTTP result lookup sends the output descriptor and maps statuses without exposing error bodies', async () => {
  const cases = [
    { status: 200, expected: 'committed' },
    { status: 202, expected: 'pending' },
    { status: 409, expected: 'pending' },
    { status: 404, expected: 'notFound' },
    { status: 410, expected: 'expired' },
    { status: 422, expected: 'rejected' },
  ];
  for (const current of cases) {
    const requests = [];
    let commandCalls = 0;
    const fetch = async (url, options) => {
      const parsed = new URL(url);
      requests.push({ parsed, options });
      if (parsed.pathname === '/v1/auth/session') return jsonResponse({ environment_id: env, player_id: player, session_id: session });
      if (parsed.pathname === '/v1/auth/csrf') return jsonResponse({ token: `csrf-${current.status}` }, 200, { 'x-csrf-token': `csrf-${current.status}` });
      if (parsed.pathname === '/v1/arena/complete') {
        commandCalls++;
        assert.equal(options.headers.get('x-crx-schema-version'), '1');
        assert.equal(options.headers.get('x-crx-message-type'), 'arena.command.complete.request');
        throw new Error('response lost');
      }
      if (parsed.pathname === '/v1/arena/complete/result') {
        assert.equal(parsed.searchParams.get('idempotency_key'), 'http-lookup-key');
        assert.equal(parsed.searchParams.get('output_message_type'), 'arena.command.complete.response');
        assert.equal(parsed.searchParams.get('output_schema_version'), '1');
        assert.equal(options.credentials, 'include');
        assert.equal(options.headers.get('x-crx-env'), env);
        if (current.status === 200) return jsonResponse({ value: '19' });
        return jsonResponse({ error: 'do-not-leak-this-body' }, current.status);
      }
      throw new Error('unexpected path');
    };
    const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch });
    await client.session.restore();
    const handle = await client.plugin(commandBinding()).commands.complete.prepare({ x: 1 }, { idempotencyKey: 'http-lookup-key' });
    await assert.rejects(handle.send(), error => error instanceof CrxError && error.kind === ErrorKind.Network && error.deliveryState === 'uncertain');
    const outcome = await handle.lookup();
    assert.equal(outcome.status, current.expected);
    if (current.expected === 'committed') assert.equal(outcome.result.value, 19n);
    assert.equal(commandCalls, 1);
    assert.ok(!JSON.stringify(outcome, (_key, value) => typeof value === 'bigint' ? value.toString() : value).includes('do-not-leak-this-body'));
    await client.dispose();
  }
});

test('public plugin queries send generated contract headers, omit credentials, and reject private access', async () => {
  const requests = [];
  const fetch = async (url, options) => {
    const parsed = new URL(url);
    requests.push({ parsed, options });
    assert.equal(parsed.pathname, '/v1/arena/public-state');
    assert.equal(parsed.searchParams.get('x'), '7');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers.get('x-crx-schema-version'), '1');
    assert.equal(options.headers.get('x-crx-message-type'), 'arena.query.public-state.request');
    assert.equal(options.headers.get('authorization'), null);
    assert.equal(options.headers.get('x-csrf-token'), null);
    return jsonResponse({ value: '9223372036854775807' });
  };
  const binding = createPluginBinding({
    ...artifact(),
    queries: {
      publicState: { name: 'publicState', kind: 'query', path: '/v1/arena/public-state', method: 'GET', requestSchema: 'Input', responseSchema: 'State', schemaVersion: 1, retry: 'read', journal: 'none', access: 'public', requestMessageType: 'arena.query.public-state.request', responseMessageType: 'arena.query.public-state.response', idempotencyRequired: false },
      privateState: { name: 'privateState', kind: 'query', path: '/v1/arena/private-state', method: 'GET', requestSchema: 'Input', responseSchema: 'State', schemaVersion: 1, retry: 'read', journal: 'none', access: 'player', requestMessageType: 'arena.query.private-state.request', responseMessageType: 'arena.query.private-state.response', idempotencyRequired: false },
    },
  });
  const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch });
  const publicPlugin = client.publicPlugin(binding);

  const result = await publicPlugin.queries.publicState({ x: 7 });
  assert.equal(result.value, 9223372036854775807n);
  await assert.rejects(
    publicPlugin.queries.privateState({ x: 7 }),
    (error) => error instanceof CrxError && error.kind === ErrorKind.CapabilityUnavailable && error.operation === 'privateState',
  );
  assert.equal(requests.length, 1);
  publicPlugin.dispose();
  await assert.rejects(publicPlugin.queries.publicState({ x: 7 }), (error) => error instanceof CrxError && error.kind === ErrorKind.Disposed);
  await client.dispose();
});

test('plugin query codec decodes nullable scalar oneOf fields with decimal int64 values', async () => {
  const responses = [
    { workItemId: 'work-1', title: 'First delivery', status: 'available', ownerId: null, availableAtMs: '1000', deadlineAtMs: '2000', version: '1' },
    { workItemId: 'work-2', title: 'Second delivery', status: 'claimed', ownerId: player, availableAtMs: '3000', deadlineAtMs: null, version: '2' },
    { workItemId: 'work-3', title: 'Invalid delivery', status: 'available', ownerId: null, availableAtMs: '4000', deadlineAtMs: 5000, version: '3' },
  ];
  const fetch = async () => jsonResponse(responses.shift());
  const int64 = { type: 'integer', format: 'int64', minimum: '-9223372036854775808', maximum: '9223372036854775807' };
  const binding = createPluginBinding({
    ...artifact(),
    schemas: {
      ...artifact().schemas,
      GetWorkItemInput: { type: 'object', properties: { workItemId: { type: 'string', minLength: 1 } }, required: ['workItemId'], additionalProperties: false },
      WorkItemStatus: { type: 'string', enum: ['available', 'claimed'] },
      WorkItem: {
        type: 'object',
        properties: {
          workItemId: { type: 'string', minLength: 1 },
          title: { type: 'string', minLength: 1 },
          status: { $ref: '#/components/schemas/WorkItemStatus' },
          ownerId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          availableAtMs: int64,
          deadlineAtMs: { oneOf: [int64, { type: 'null' }] },
          version: int64,
        },
        required: ['workItemId', 'title', 'status', 'ownerId', 'availableAtMs', 'deadlineAtMs', 'version'],
        additionalProperties: false,
      },
      Ambiguous: { oneOf: [{ type: 'string' }, { type: 'string' }] },
    },
    queries: {
      getWorkItem: { name: 'getWorkItem', kind: 'query', path: '/v1/arena/work-items/get', method: 'GET', requestSchema: 'GetWorkItemInput', responseSchema: 'WorkItem', schemaVersion: 1, retry: 'read', journal: 'none', access: 'public', requestMessageType: 'arena.query.work-items.get.request', responseMessageType: 'arena.query.work-items.get.response', idempotencyRequired: false },
    },
  });
  const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch });
  const query = client.publicPlugin(binding).queries.getWorkItem;

  const unowned = await query({ workItemId: 'work-1' });
  assert.equal(unowned.ownerId, null);
  assert.equal(unowned.deadlineAtMs, 2000n);
  assert.equal(unowned.availableAtMs, 1000n);
  const openEnded = await query({ workItemId: 'work-2' });
  assert.equal(openEnded.ownerId, player);
  assert.equal(openEnded.deadlineAtMs, null);
  assert.equal(openEnded.version, 2n);
  await assert.rejects(
    query({ workItemId: 'work-3' }),
    (error) => error instanceof CrxError && error.kind === ErrorKind.Contract,
  );
  assert.throws(
    () => binding.codec.decodeValue('Ambiguous', 'matches-both'),
    (error) => error instanceof CrxError && error.kind === ErrorKind.Contract,
  );
  await client.dispose();
});

test('public plugin queries preserve an API base path', async () => {
  let requestedPath;
  const fetch = async (url, options) => {
    const parsed = new URL(url);
    requestedPath = `${parsed.pathname}${parsed.search}`;
    assert.equal(options.credentials, 'omit');
    return jsonResponse({ value: '7' });
  };
  const binding = createPluginBinding({
    ...artifact(),
    queries: {
      publicState: { name: 'publicState', kind: 'query', path: '/v1/arena/public-state', method: 'GET', requestSchema: 'Input', responseSchema: 'State', schemaVersion: 1, retry: 'read', journal: 'none', access: 'public', requestMessageType: 'arena.query.public-state.request', responseMessageType: 'arena.query.public-state.response', idempotencyRequired: false },
    },
  });
  const client = createPlayerClient({ baseUrl: 'https://api.example.test/api/openplay', environmentId: env, fetch });

  const result = await client.publicPlugin(binding).queries.publicState({ x: 7 });

  assert.equal(result.value, 7n);
  assert.equal(requestedPath, '/api/openplay/v1/arena/public-state?x=7');
  await client.dispose();
});

test('public plugin query flights are shared, subscriber abort is isolated, and last abort cancels the fetch', async () => {
  let calls = 0;
  let networkSignal;
  let resolveFetch;
  const fetch = async (_url, options) => {
    calls++;
    networkSignal = options.signal;
    return new Promise((resolve) => { resolveFetch = resolve; });
  };
  const binding = createPluginBinding({
    ...artifact(),
    queries: {
      publicState: { name: 'publicState', kind: 'query', path: '/v1/arena/public-state', method: 'GET', requestSchema: 'Input', responseSchema: 'State', schemaVersion: 1, retry: 'read', journal: 'none', access: 'public', requestMessageType: 'arena.query.public-state.request', responseMessageType: 'arena.query.public-state.response', idempotencyRequired: false },
    },
  });
  const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch });
  const publicPlugin = client.publicPlugin(binding);
  const firstController = new AbortController();
  const first = publicPlugin.queries.publicState({ x: 7 }, { signal: firstController.signal });
  const second = publicPlugin.queries.publicState({ x: 7 });
  await tick();
  assert.equal(calls, 1);
  firstController.abort();
  await assert.rejects(first, (error) => error instanceof CrxError && error.kind === ErrorKind.Cancelled);
  assert.equal(networkSignal.aborted, false);

  resolveFetch(jsonResponse({ value: '9' }));
  assert.equal((await second).value, 9n);
  assert.equal(networkSignal.aborted, true);

  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  await assert.rejects(
    publicPlugin.queries.publicState({ x: 7 }, { signal: alreadyAborted.signal }),
    (error) => error instanceof CrxError && error.kind === ErrorKind.Cancelled,
  );
  assert.equal(calls, 1);
  await client.dispose();
});

test('public plugin dispose immediately fences subscribers, aborts the underlying fetch, and prevents new work', async () => {
  let calls = 0;
  let networkSignal;
  let resolveFetch;
  const fetch = async (_url, options) => {
    calls++;
    networkSignal = options.signal;
    return new Promise((resolve) => { resolveFetch = resolve; });
  };
  const binding = createPluginBinding({
    ...artifact(),
    queries: {
      publicState: { name: 'publicState', kind: 'query', path: '/v1/arena/public-state', method: 'GET', requestSchema: 'Input', responseSchema: 'State', schemaVersion: 1, retry: 'read', journal: 'none', access: 'public', requestMessageType: 'arena.query.public-state.request', responseMessageType: 'arena.query.public-state.response', idempotencyRequired: false },
    },
  });
  const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch });
  const publicPlugin = client.publicPlugin(binding);
  const pending = publicPlugin.queries.publicState({ x: 7 });
  await tick();
  publicPlugin.dispose();
  await assert.rejects(pending, (error) => error instanceof CrxError && error.kind === ErrorKind.Disposed);
  assert.equal(networkSignal.aborted, true);
  await assert.rejects(publicPlugin.queries.publicState({ x: 7 }), (error) => error instanceof CrxError && error.kind === ErrorKind.Disposed);
  assert.equal(calls, 1);
  resolveFetch(jsonResponse({ value: '10' }));
  await tick();
  await client.dispose();
});

test('player refresh is single-flight and does not blind-retry a lost refresh response', async () => {
  let refreshCalls = 0;
  const fetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/v1/auth/csrf') return jsonResponse({ token: 'csrf' }, 200, { 'x-csrf-token': 'csrf' });
    if (path === '/v1/auth/refresh') { refreshCalls++; throw new Error('connection lost'); }
    if (path === '/v1/auth/session') return jsonResponse({ environment_id: env, player_id: player, session_id: session });
    throw new Error('unexpected path');
  };
  const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch });
  const first = client.session.refresh();
  const second = client.session.refresh();
  assert.strictEqual(first, second);
  const state = await first;
  assert.equal(state.status, 'authenticated');
  assert.equal(refreshCalls, 1);
  await client.dispose();
});

test('realtime authenticates with a first ticket frame and preserves decimal-string counters', async () => {
  FakeWebSocket.instances.length = 0;
  let current = { environmentId: env, playerId: player, generation: 1n };
  const fetch = async (url, options) => {
    assert.equal(options.credentials, 'include');
    assert.equal(options.headers.get('x-crx-env'), env);
    assert.equal(new URL(url).pathname, '/v1/realtime/tickets');
    return jsonResponse({ ticket: 'one-use-ticket' });
  };
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({
    baseUrl: 'https://api.example.test', environmentId: env, fetch,
    getSession: () => current, webSocket: (url, protocols) => new FakeWebSocket(url, protocols),
    autoReconnect: false, heartbeatMs: 60_000,
  });
  const first = realtime.connect();
  const second = realtime.connect();
  assert.strictEqual(first, second);
  await new Promise((resolve) => setImmediate(resolve));
  const socket = FakeWebSocket.instances[0];
  assert.ok(socket);
  assert.equal(new URL(socket.url).search, '');
  assert.deepEqual(socket.protocols, ['openplay.realtime.v1']);
  socket.open();
  assert.deepEqual(socket.sent[0], { type: 'Authenticate', protocolVersion: 1, ticket: 'one-use-ticket' });
  socket.receive({ type: 'Ready', protocolVersion: 1, connectionId: connection, playerId: player, sessionEpoch: '7', authorityGeneration: '3' });
  await first;
  const joinPromise = realtime.join(binding.modules.drive, { sceneId: scene });
  const joinFrame = socket.sent.at(-1);
  assert.equal(joinFrame.type, 'Join');
  socket.receive({ type: 'Joined', requestId: joinFrame.requestId, subscriptionId: subscription, target: { kind: 'Scene', sceneId: scene } });
  const joined = await joinPromise;
  const snapshots = [];
  joined.on(binding.modules.drive.state, (value, meta) => snapshots.push({ value, meta }));
  socket.receive({ type: 'Snapshot', subscriptionId: subscription, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '1', payload: { value: '10' } });
  socket.receive({ type: 'Snapshot', subscriptionId: subscription, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '2', payload: { value: '11' } });
  await Promise.resolve();
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].value.value, 11n);
  assert.equal(joined.snapshot.revision, 2n);
  const input = joined.input.send({ x: 4 });
  const inputFrame = socket.sent.at(-1);
  assert.equal(inputFrame.type, 'Input');
  assert.equal(inputFrame.sessionEpoch, '7');
  assert.equal(inputFrame.inputSeq, '1');
  socket.receive({ type: 'Ack', requestId: inputFrame.requestId, inputSeq: '1', status: RealtimeAckStatus.Applied, revision: '3' });
  assert.deepEqual(await input, { status: RealtimeAckStatus.Applied, inputSeq: 1n, revision: 3n });
  realtime.dispose();
  current = { ...current, generation: 2n };
});

test('shared audience snapshot ordering is tracked independently per resource', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  const otherResource = '00000000-0000-0000-0000-00000000000e';
  const values = [];
  joined.on(binding.modules.drive.state, (value) => values.push(value.value));
  socket.receive({ type: 'Snapshot', subscriptionId: subscription, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '5', payload: { value: '5' } });
  socket.receive({ type: 'Snapshot', subscriptionId: subscription, resourceId: otherResource, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '1', payload: { value: '1' } });
  socket.receive({ type: 'Snapshot', subscriptionId: subscription, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '4', payload: { value: '4' } });
  await Promise.resolve();
  assert.deepEqual(values, [5n, 1n]);
  assert.equal(joined.snapshot.resourceId, otherResource);
  assert.equal(joined.snapshot.revision, 1n);
  await realtime.close();
});

test('realtime ticket deadline bounds a fetch that ignores AbortSignal', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = () => new Promise(() => {});
  const realtime = new RealtimeClient({
    ...realtimeOptions(current, fetch, { clock, authTimeoutMs: 25, autoReconnect: false }),
  });
  const connecting = realtime.connect();
  await tick();
  clock.advance(25);
  await assert.rejects(connecting, (error) => error instanceof CrxError && error.kind === ErrorKind.Timeout);
  realtime.dispose();
});

test('realtime ticket deadline bounds a CSRF provider that never settles', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => { throw new Error('fetch must wait for CSRF'); };
  const realtime = new RealtimeClient({
    ...realtimeOptions(current, fetch, {
      clock,
      authTimeoutMs: 25,
      autoReconnect: false,
      getCsrfToken: () => new Promise(() => {}),
    }),
  });
  const connecting = realtime.connect();
  await tick();
  clock.advance(25);
  await assert.rejects(connecting, (error) => error instanceof CrxError && error.kind === ErrorKind.Timeout);
  realtime.dispose();
});

test('realtime ticket deadline bounds a response body reader that ignores AbortSignal', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const body = new ReadableStream({ pull: () => new Promise(() => {}) });
  const fetch = async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  const realtime = new RealtimeClient({
    ...realtimeOptions(current, fetch, { clock, authTimeoutMs: 25, autoReconnect: false }),
  });
  const connecting = realtime.connect();
  await tick();
  clock.advance(25);
  await assert.rejects(connecting, (error) => error instanceof CrxError && error.kind === ErrorKind.Timeout);
  realtime.dispose();
});

test('stale socket callbacks cannot deliver frames after the realtime scope is invalidated', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  const snapshots = [];
  joined.on(binding.modules.drive.state, (value) => snapshots.push(value));
  socket.receive({ type: 'Snapshot', subscriptionId: subscription, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '1', payload: { value: '1' } });
  await Promise.resolve();
  const staleCallback = socket.onmessage;
  realtime.invalidate();
  current.value = { environmentId: env, playerId: player, generation: 2n };
  staleCallback?.({ data: JSON.stringify({ type: 'Snapshot', subscriptionId: subscription, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '2', payload: { value: '2' } }) });
  await Promise.resolve();
  assert.equal(snapshots.length, 1);
  assert.equal(joined.state, 'stale');
  realtime.dispose();
});

test('reconnect obtains a fresh ticket and sends the actor-bound cursor in Join', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  let tickets = 0;
  const fetch = async () => { tickets++; return jsonResponse({ ticket: 'one-use-ticket' }); };
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), clock, random: () => 0, maxReconnectAttempts: 1 });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  socket.receive({ type: 'DurableRecovery', subscriptionId: subscription, cursor, barrierSequence: '1', coveredEventIds: [] });
  assert.equal(joined.cursor, cursor);
  socket.close(1006, 'network lost');
  assert.equal(realtime.state.status, 'backoff');
  clock.advance(1000);
  await tick();
  await tick();
  const reconnected = FakeWebSocket.instances.at(-1);
  assert.ok(reconnected);
  assert.equal(tickets, 2);
  reconnected.open();
  reconnected.receive({ type: 'Ready', protocolVersion: 1, connectionId: connection2, playerId: player, sessionEpoch: '8', authorityGeneration: '3' });
  await tick();
  await tick();
  const resumeFrame = reconnected.sent.at(-1);
  assert.equal(resumeFrame.type, 'Join');
  assert.equal(resumeFrame.cursor, cursor);
  reconnected.receive({ type: 'Joined', requestId: resumeFrame.requestId, subscriptionId: subscription2, target: { kind: 'Scene', sceneId: scene } });
  await tick();
  assert.equal(joined.id, subscription2);
  assert.equal(joined.state, 'recovering');
  reconnected.receive({ type: 'DurableRecovery', subscriptionId: subscription2, cursor, barrierSequence: '1', coveredEventIds: [] });
  await tick();
  assert.equal(joined.state, 'live');
  await realtime.close();
});

test('automatic recovery and explicit resume share one flight through terminal DurableRecovery', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), clock, random: () => 0, maxReconnectAttempts: 1 });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  socket.receive({ type: 'Snapshot', subscriptionId: subscription, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '1', payload: { value: '1' } });
  socket.receive({ type: 'DurableRecovery', subscriptionId: subscription, cursor, barrierSequence: '0', coveredEventIds: [] });
  await Promise.resolve();

  const { reconnected, joinFrame } = await beginAutomaticRecovery(realtime, socket, clock);
  const beforeJoined = joined.resume();
  reconnected.receive({ type: 'Joined', requestId: joinFrame.requestId, subscriptionId: subscription2, target: { kind: 'Scene', sceneId: scene } });
  await tick();
  let settled = false;
  void beforeJoined.then(() => { settled = true; }, () => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  const afterJoined = joined.resume();
  assert.strictEqual(afterJoined, beforeJoined);
  assert.equal(reconnected.sent.filter((frame) => frame.type === 'Join').length, 1);

  reconnected.receive({ type: 'Snapshot', subscriptionId: subscription2, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '2', revision: '1', payload: { value: '2' } });
  await tick();
  assert.equal(settled, false);
  assert.equal(joined.state, 'recovering');
  reconnected.receive({ type: 'DurableRecovery', subscriptionId: subscription2, cursor, barrierSequence: '0', coveredEventIds: [] });
  await Promise.all([beforeJoined, afterJoined]);
  assert.equal(joined.state, 'live');
  assert.equal(joined.snapshot.revision, 1n);
  await realtime.close();
});

test('leave waits for DurableRecovery before removing a recovering subscription', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), clock, random: () => 0, maxReconnectAttempts: 1 });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  socket.receive({ type: 'DurableRecovery', subscriptionId: subscription, cursor, barrierSequence: '0', coveredEventIds: [] });

  const { reconnected, joinFrame } = await beginAutomaticRecovery(realtime, socket, clock);
  reconnected.receive({ type: 'Joined', requestId: joinFrame.requestId, subscriptionId: subscription2, target: { kind: 'Scene', sceneId: scene } });
  await tick();
  const leaving = joined.leave();
  let leaveSettled = false;
  void leaving.then(() => { leaveSettled = true; }, () => { leaveSettled = true; });
  await Promise.resolve();
  assert.equal(leaveSettled, false);
  assert.equal(reconnected.sent.some((frame) => frame.type === 'Leave'), false);

  reconnected.receive({ type: 'DurableRecovery', subscriptionId: subscription2, cursor, barrierSequence: '0', coveredEventIds: [] });
  await tick();
  const leaveFrame = reconnected.sent.at(-1);
  assert.equal(leaveFrame.type, 'Leave');
  assert.equal(leaveFrame.subscriptionId, subscription2);
  reconnected.receive({ type: 'Left', requestId: leaveFrame.requestId, subscriptionId: subscription2 });
  await leaving;
  assert.equal(joined.state, 'stale');
  assert.equal(realtime.state.status, 'ready');
  await realtime.close();
});

test('dispose rejects a Snapshot-complete recovery flight and fences its late DurableRecovery', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), clock, random: () => 0, maxReconnectAttempts: 1 });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  socket.receive({ type: 'Snapshot', subscriptionId: subscription, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '1', payload: { value: '1' } });
  socket.receive({ type: 'DurableRecovery', subscriptionId: subscription, cursor, barrierSequence: '0', coveredEventIds: [] });
  await Promise.resolve();

  const { reconnected, joinFrame } = await beginAutomaticRecovery(realtime, socket, clock);
  const recovery = joined.resume();
  reconnected.receive({ type: 'Joined', requestId: joinFrame.requestId, subscriptionId: subscription2, target: { kind: 'Scene', sceneId: scene } });
  await tick();
  reconnected.receive({ type: 'Snapshot', subscriptionId: subscription2, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '2', revision: '1', payload: { value: '2' } });
  await tick();
  assert.equal(joined.state, 'recovering');
  const lateMessage = reconnected.onmessage;
  realtime.dispose();
  await assert.rejects(recovery, (error) => error instanceof CrxError && error.kind === ErrorKind.Disposed);
  lateMessage?.({ data: JSON.stringify({ type: 'DurableRecovery', subscriptionId: subscription2, cursor, barrierSequence: '0', coveredEventIds: [] }) });
  await tick();
  assert.equal(joined.state, 'stale');
  assert.equal(realtime.state.status, 'closed');
});

test('a module without state stays live across reconnect and resumes without a cursor', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact({ includeState: false }));
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), clock, random: () => 0, maxReconnectAttempts: 1 });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  assert.equal(joined.state, 'live');
  socket.close(1006, 'network lost');
  assert.equal(joined.state, 'live');
  clock.advance(1000);
  await tick();
  await tick();
  const reconnected = FakeWebSocket.instances.at(-1);
  assert.ok(reconnected);
  reconnected.open();
  reconnected.receive({ type: 'Ready', protocolVersion: 1, connectionId: connection2, playerId: player, sessionEpoch: '8', authorityGeneration: '3' });
  await tick();
  await tick();
  const resumeFrame = reconnected.sent.at(-1);
  assert.equal(resumeFrame.type, 'Join');
  assert.equal(Object.hasOwn(resumeFrame, 'cursor'), false);
  reconnected.receive({ type: 'Joined', requestId: resumeFrame.requestId, subscriptionId: subscription2, target: { kind: 'Scene', sceneId: scene } });
  await tick();
  assert.equal(joined.state, 'live');
  await realtime.close();
});

test('realtime durable command correlates a committed result and ignores its duplicate', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = commandBinding();
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);

  const handle = realtime.command(binding.commands.complete, { x: 7 }, { idempotencyKey: 'complete-key', expectedVersion: 3n });
  const resultPromise = handle.send();
  const frame = socket.sent.at(-1);
  assert.deepEqual(frame, {
    type: 'Command', protocolVersion: 1, requestId: frame.requestId,
    pluginId: 'arena', messageType: 'arena.command.complete.request', schemaVersion: 1,
    idempotencyKey: 'complete-key', expectedVersion: '3', payload: { x: 7 },
  });
  socket.receive({ type: 'CommandResult', requestId: frame.requestId, messageType: 'arena.command.complete.response', schemaVersion: 1, payload: { value: '42' } });
  assert.equal((await resultPromise).value, 42n);
  assert.equal(handle.state, 'confirmed');
  assert.equal(handle.result.value, 42n);

  socket.receive({ type: 'CommandResult', requestId: frame.requestId, messageType: 'arena.command.complete.response', schemaVersion: 1, payload: { value: '42' } });
  assert.equal(realtime.state.status, 'ready');
  await realtime.close();
});

test('correlated retryable realtime Error becomes uncertain and resumes with the same logical key', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = commandBinding();
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const handle = realtime.command(binding.commands.complete, { x: 8 }, { idempotencyKey: 'retryable-key' });

  const first = handle.send();
  const firstFrame = socket.sent.at(-1);
  socket.receive({ type: 'Error', requestId: firstFrame.requestId, code: 'Unavailable', retryable: true });
  await assert.rejects(first, (error) => error instanceof CrxError && error.kind === ErrorKind.Realtime && error.deliveryState === 'uncertain' && error.operation === 'complete');
  assert.equal(handle.state, 'uncertain');

  const second = handle.resume();
  const secondFrame = socket.sent.at(-1);
  assert.notEqual(secondFrame.requestId, firstFrame.requestId);
  assert.equal(secondFrame.idempotencyKey, 'retryable-key');
  socket.receive({ type: 'CommandResult', requestId: secondFrame.requestId, messageType: 'arena.command.complete.response', schemaVersion: 1, payload: { value: '9' } });
  assert.equal((await second).value, 9n);
  await realtime.close();
});

test('socket transport failure fences every pending command before reconnect', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = commandBinding();
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const handle = realtime.command(binding.commands.complete, { x: 12 }, { idempotencyKey: 'socket-loss-key' });
  const pending = handle.send();
  const frame = socket.sent.at(-1);
  const staleMessageHandler = socket.onmessage;

  socket.onerror?.({});
  await assert.rejects(pending, (error) => error instanceof CrxError && error.kind === ErrorKind.UnknownOutcome && error.deliveryState === 'uncertain');
  assert.equal(handle.state, 'uncertain');

  // The old correlation is fenced even if a native callback was already
  // queued when the socket failed; it cannot poison the next connection.
  staleMessageHandler?.({ data: JSON.stringify({ type: 'CommandResult', requestId: frame.requestId, messageType: 'arena.command.complete.response', schemaVersion: 1, payload: { value: '12' } }) });
  assert.equal(realtime.state.status, 'recovering');
  await realtime.close();
});

test('connection-level authentication failure fences unrelated pending commands', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = commandBinding();
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const handle = realtime.command(binding.commands.complete, { x: 13 }, { idempotencyKey: 'auth-loss-key' });
  const pending = handle.send();
  socket.receive({ type: 'Error', code: 'AuthenticationFailed', retryable: false });
  await assert.rejects(pending, (error) => error instanceof CrxError && error.kind === ErrorKind.UnknownOutcome && error.deliveryState === 'uncertain');
  assert.equal(handle.state, 'uncertain');
  assert.equal(realtime.state.status, 'reauthRequired');
  await realtime.close();
});

test('a synchronous injected deadline does not write a command after local fencing', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const normalSetTimeout = clock.setTimeout;
  clock.setTimeout = (callback, milliseconds) => {
    if (milliseconds === 1) {
      callback();
      return { immediate: true };
    }
    return normalSetTimeout(callback, milliseconds);
  };
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = commandBinding();
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), clock, autoReconnect: false });
  const socket = await openRealtime(realtime);
  const handle = realtime.command(binding.commands.complete, { x: 14 }, { idempotencyKey: 'immediate-deadline-key' });
  const sentBefore = socket.sent.length;
  const pending = handle.send({ timeoutMs: 1 });
  await assert.rejects(pending, (error) => error instanceof CrxError && error.kind === ErrorKind.Timeout && error.deliveryState === 'prepared');
  assert.equal(handle.state, 'prepared');
  assert.equal(socket.sent.length, sentBefore);
  await realtime.close();
});

test('non-retryable correlated realtime Error rejects the command and does not create a new attempt', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = commandBinding();
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const handle = realtime.command(binding.commands.complete, { x: 9 }, { idempotencyKey: 'rejected-key' });
  const first = handle.send();
  const sentCount = socket.sent.length;
  const frame = socket.sent.at(-1);
  socket.receive({ type: 'Error', requestId: frame.requestId, code: 'InvalidPayload', retryable: false });
  await assert.rejects(first, (error) => error instanceof CrxError && error.kind === ErrorKind.Realtime && error.deliveryState === 'rejected' && error.operation === 'complete');
  assert.equal(handle.state, 'rejected');
  await assert.rejects(handle.send(), (error) => error instanceof CrxError && error.deliveryState === 'rejected');
  assert.equal(socket.sent.length, sentCount);
  await realtime.close();
});

test('realtime command timeout fences the request, ignores a late result, then expires the tombstone', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = commandBinding();
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), clock, autoReconnect: false });
  const socket = await openRealtime(realtime);
  const handle = realtime.command(binding.commands.complete, { x: 10 }, { idempotencyKey: 'timeout-key' });
  const pending = handle.send({ timeoutMs: 1_000 });
  const frame = socket.sent.at(-1);
  clock.advance(1_000);
  await assert.rejects(pending, (error) => error instanceof CrxError && error.kind === ErrorKind.UnknownOutcome && error.deliveryState === 'uncertain');
  assert.equal(handle.state, 'uncertain');

  socket.receive({ type: 'CommandResult', requestId: frame.requestId, messageType: 'arena.command.complete.response', schemaVersion: 1, payload: { value: '10' } });
  assert.equal(realtime.state.status, 'ready');
  clock.advance(60_001);
  socket.receive({ type: 'CommandResult', requestId: frame.requestId, messageType: 'arena.command.complete.response', schemaVersion: 1, payload: { value: '10' } });
  assert.equal(realtime.state.status, 'upgradeRequired');
  await realtime.close();
});

test('mismatched or invalid realtime command results become unknown outcome protocol failures', async () => {
  for (const response of [
    { messageType: 'arena.command.other.response', schemaVersion: 1, payload: { value: '1' } },
    { messageType: 'arena.command.complete.response', schemaVersion: 2, payload: { value: '1' } },
    { messageType: 'arena.command.complete.response', schemaVersion: 1, payload: { value: 'not-an-int' } },
  ]) {
    FakeWebSocket.instances.length = 0;
    const current = { value: { environmentId: env, playerId: player, generation: 1n } };
    const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
    const binding = commandBinding();
    const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
    const socket = await openRealtime(realtime);
    const handle = realtime.command(binding.commands.complete, { x: 11 }, { idempotencyKey: `bad-${response.schemaVersion}-${response.messageType}` });
    const pending = handle.send();
    const frame = socket.sent.at(-1);
    socket.receive({ type: 'CommandResult', requestId: frame.requestId, ...response });
    await assert.rejects(pending, (error) => error instanceof CrxError && error.kind === ErrorKind.UnknownOutcome && error.deliveryState === 'uncertain');
    assert.equal(realtime.state.status, 'upgradeRequired');
    await realtime.close();
  }
});

test('unsolicited realtime command result is a protocol failure', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = commandBinding();
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  socket.receive({ type: 'CommandResult', requestId: connection, messageType: 'arena.command.complete.response', schemaVersion: 1, payload: { value: '1' } });
  assert.equal(realtime.state.status, 'upgradeRequired');
  await realtime.close();
});

test('leave is single-flight and idempotent, while a pending input becomes an explicit unknown outcome', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  socket.receive({ type: 'Snapshot', subscriptionId: subscription, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '1', payload: { value: '1' } });
  await Promise.resolve();
  const pendingInput = joined.input.send({ x: 1 });
  const inputOutcome = assert.rejects(pendingInput, (error) => error instanceof CrxError && error.kind === ErrorKind.UnknownOutcome);
  const firstLeave = joined.leave();
  const secondLeave = joined.leave();
  assert.strictEqual(firstLeave, secondLeave);
  const leaveFrame = socket.sent.at(-1);
  assert.equal(leaveFrame.type, 'Leave');
  socket.receive({ type: 'Left', requestId: leaveFrame.requestId, subscriptionId: subscription });
  await Promise.all([firstLeave, secondLeave, inputOutcome]);
  assert.equal(joined.state, 'stale');
  assert.equal(socket.sent.filter((frame) => frame.type === 'Leave').length, 1);
  await joined.leave();
  await assert.rejects(joined.input.send({ x: 1 }), (error) => error instanceof CrxError && error.kind === ErrorKind.Disposed);
  await realtime.close();
});

test('failed leave clears its intent so automatic reconnect can recover the subscription', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), clock, random: () => 0, maxReconnectAttempts: 1 });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  socket.receive({ type: 'Snapshot', subscriptionId: subscription, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '1', payload: { value: '1' } });
  await Promise.resolve();
  const pendingInput = joined.input.send({ x: 1 });
  const inputOutcome = assert.rejects(pendingInput, (error) => error instanceof CrxError && error.kind === ErrorKind.UnknownOutcome);
  const leave = joined.leave();
  const leaveOutcome = assert.rejects(leave, (error) => error instanceof CrxError && error.kind === ErrorKind.Realtime);
  socket.close(1006, 'network lost');
  await inputOutcome;
  await leaveOutcome;
  clock.advance(1000);
  await tick();
  await tick();
  const reconnected = FakeWebSocket.instances.at(-1);
  assert.ok(reconnected);
  reconnected.open();
  reconnected.receive({ type: 'Ready', protocolVersion: 1, connectionId: connection2, playerId: player, sessionEpoch: '8', authorityGeneration: '3' });
  await tick();
  await tick();
  const recoveryJoin = reconnected.sent.at(-1);
  assert.equal(recoveryJoin.type, 'Join');
  reconnected.receive({ type: 'Joined', requestId: recoveryJoin.requestId, subscriptionId: subscription2, target: { kind: 'Scene', sceneId: scene } });
  await tick();
  assert.equal(joined.state, 'recovering');
  reconnected.receive({ type: 'Snapshot', subscriptionId: subscription2, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '2', revision: '1', payload: { value: '2' } });
  await Promise.resolve();
  assert.equal(joined.state, 'live');
  await realtime.close();
});

test('ResyncRequired triggers one automatic full resync and a second resync failure fences stale', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  socket.receive({ type: 'Snapshot', subscriptionId: subscription, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '1', payload: { value: '1' } });
  await Promise.resolve();
  const firstInput = joined.input.send({ x: 1 });
  const firstInputFrame = socket.sent.at(-1);
  socket.receive({ type: 'Ack', requestId: firstInputFrame.requestId, inputSeq: '1', status: RealtimeAckStatus.ResyncRequired });
  assert.equal((await firstInput).status, RealtimeAckStatus.ResyncRequired);
  assert.equal(joined.state, 'recovering');
  const firstResync = socket.sent.at(-1);
  assert.equal(firstResync.type, 'Join');
  assert.equal(Object.hasOwn(firstResync, 'cursor'), false);
  socket.receive({ type: 'Joined', requestId: firstResync.requestId, subscriptionId: subscription2, target: { kind: 'Scene', sceneId: scene } });
  await tick();
  socket.receive({ type: 'Snapshot', subscriptionId: subscription2, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '2', revision: '1', payload: { value: '2' } });
  await Promise.resolve();
  assert.equal(joined.state, 'live');

  const secondInput = joined.input.send({ x: 2 });
  const secondInputFrame = socket.sent.at(-1);
  socket.receive({ type: 'Ack', requestId: secondInputFrame.requestId, inputSeq: '1', status: RealtimeAckStatus.ResyncRequired });
  await secondInput;
  const secondResync = socket.sent.at(-1);
  assert.equal(secondResync.type, 'Join');
  socket.receive({ type: 'Error', requestId: secondResync.requestId, code: 'ResyncRequired', retryable: false });
  await tick();
  assert.equal(joined.state, 'stale');
  assert.equal(socket.sent.filter((frame) => frame.type === 'Join').length, 3);
  await realtime.close();
});

test('a live subscription stays writable while another multiplexed subscription recovers', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);

  const firstJoin = realtime.join(binding.modules.drive, { sceneId: scene });
  const firstJoinFrame = socket.sent.at(-1);
  socket.receive({ type: 'Joined', requestId: firstJoinFrame.requestId, subscriptionId: subscription, target: { kind: 'Scene', sceneId: scene } });
  const first = await firstJoin;
  socket.receive({ type: 'Snapshot', subscriptionId: subscription, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '1', payload: { value: '1' } });
  await Promise.resolve();
  assert.equal(first.state, 'live');

  const secondScene = '77777777-7777-4777-8777-777777777777';
  const secondJoin = realtime.join(binding.modules.drive, { sceneId: secondScene });
  const secondJoinFrame = socket.sent.at(-1);
  socket.receive({ type: 'Joined', requestId: secondJoinFrame.requestId, subscriptionId: subscription2, target: { kind: 'Scene', sceneId: secondScene } });
  const second = await secondJoin;
  assert.equal(second.state, 'recovering');
  assert.equal(realtime.state.status, 'recovering');

  const input = first.input.send({ x: 1 });
  const inputFrame = socket.sent.at(-1);
  assert.equal(inputFrame.type, 'Input');
  assert.equal(inputFrame.subscriptionId, subscription);
  socket.receive({ type: 'Ack', requestId: inputFrame.requestId, inputSeq: inputFrame.inputSeq, status: RealtimeAckStatus.Applied, revision: '2' });
  assert.deepEqual(await input, { status: RealtimeAckStatus.Applied, inputSeq: 1n, revision: 2n });

  assert.deepEqual(await first.signal.send(binding.modules.drive.signals.horn, 'ok'), { status: 'sent', reason: null });
  const signalFrame = socket.sent.at(-1);
  assert.equal(signalFrame.type, 'Input');
  assert.equal(signalFrame.subscriptionId, subscription);
  await realtime.close();
});

/** TD-2095: bağlantı durumu yüzünden reddedilen işlemin sabit biçimi (`Realtime` + `connection_not_ready` + işlem etiketi). */
function connectionNotReady(operation) {
  return (error) => error instanceof CrxError
    && error.kind === ErrorKind.Realtime
    && error.code === RealtimeClientErrorCode.ConnectionNotReady
    && error.operation === operation;
}

const guestScene = '77777777-7777-4777-8777-777777777777';

function snapshotFrame(subscriptionId, value = '1') {
  return { type: 'Snapshot', subscriptionId, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '1', payload: { value } };
}

test('TD-2095: the connection_not_ready code is a stable enum value', () => {
  assert.equal(RealtimeClientErrorCode.ConnectionNotReady, 'connection_not_ready');
});

test('TD-2095: two sequential joins to two state scenes succeed before either scene has received its first snapshot', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);

  const hostJoin = realtime.join(binding.modules.drive, { sceneId: scene });
  const hostFrame = socket.sent.at(-1);
  assert.equal(hostFrame.type, 'Join');
  socket.receive({ type: 'Joined', requestId: hostFrame.requestId, subscriptionId: subscription, target: { kind: 'Scene', sceneId: scene } });
  const host = await hostJoin;
  // Aboneliğin ilk anlık görüntüsü gelmedi: bağlantı `recovering`'dir (TD-2095'in tetikleyicisi) ama soket sağlıklıdır.
  assert.equal(host.state, 'recovering');
  assert.equal(realtime.state.status, 'recovering');

  const guestJoin = realtime.join(binding.modules.drive, { sceneId: guestScene });
  const guestFrame = socket.sent.at(-1);
  assert.equal(guestFrame.type, 'Join');
  assert.deepEqual(guestFrame.target, { kind: 'Scene', sceneId: guestScene });
  assert.notEqual(guestFrame.requestId, hostFrame.requestId);
  socket.receive({ type: 'Joined', requestId: guestFrame.requestId, subscriptionId: subscription2, target: { kind: 'Scene', sceneId: guestScene } });
  const guest = await guestJoin;
  assert.equal(guest.state, 'recovering');
  assert.equal(realtime.state.status, 'recovering');

  socket.receive(snapshotFrame(subscription, '1'));
  await Promise.resolve();
  assert.equal(host.state, 'live');
  assert.equal(realtime.state.status, 'recovering', 'the other scene still waits for its first snapshot');
  socket.receive(snapshotFrame(subscription2, '2'));
  await Promise.resolve();
  assert.equal(guest.state, 'live');
  assert.equal(realtime.state.status, 'live');
  assert.equal(socket.sent.filter((frame) => frame.type === 'Join').length, 2);
  await realtime.close();
});

test('TD-2095: a join while the socket is gone rejects with connection_not_ready and puts nothing on the wire', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const first = await joinRealtime(realtime, binding, socket);
  socket.receive(snapshotFrame(subscription));
  await Promise.resolve();
  assert.equal(first.state, 'live');

  socket.close(1006, 'network lost');
  assert.equal(realtime.state.status, 'recovering', 'a real drop also reports recovering; only the missing socket tells it apart');
  const joinsBefore = socket.sent.filter((frame) => frame.type === 'Join').length;
  await assert.rejects(realtime.join(binding.modules.drive, { sceneId: guestScene }), connectionNotReady('join'));
  assert.equal(socket.sent.filter((frame) => frame.type === 'Join').length, joinsBefore);
  await realtime.close();
});

test('TD-2095: a join during backoff rejects with connection_not_ready, and joins work again once the reconnect has recovered', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), clock, random: () => 0, maxReconnectAttempts: 1 });
  const socket = await openRealtime(realtime);
  const first = await joinRealtime(realtime, binding, socket);
  socket.receive(snapshotFrame(subscription));
  await Promise.resolve();
  assert.equal(first.state, 'live');

  const { reconnected, joinFrame } = await beginAutomaticRecovery(realtime, socket, clock);
  // Yeni soket kimliği doğrulandı ama abonelik kurtarma uçuşu sürüyor: bu gerçek bir yeniden bağlanmadır.
  assert.equal(realtime.state.status, 'recovering');
  assert.equal(first.state, 'recovering');
  await assert.rejects(realtime.join(binding.modules.drive, { sceneId: guestScene }), connectionNotReady('join'));
  assert.equal(reconnected.sent.filter((frame) => frame.type === 'Join').length, 1, 'only the recovery join of the existing subscription');

  reconnected.receive({ type: 'Joined', requestId: joinFrame.requestId, subscriptionId: subscription2, target: { kind: 'Scene', sceneId: scene } });
  await tick();
  await assert.rejects(realtime.join(binding.modules.drive, { sceneId: guestScene }), connectionNotReady('join'), 'recovery still waits for its snapshot');
  reconnected.receive(snapshotFrame(subscription2, '2'));
  await tick();
  assert.equal(first.state, 'live');
  assert.equal(realtime.state.status, 'live');

  const secondJoin = realtime.join(binding.modules.drive, { sceneId: guestScene });
  const secondFrame = reconnected.sent.at(-1);
  assert.equal(secondFrame.type, 'Join');
  reconnected.receive({ type: 'Joined', requestId: secondFrame.requestId, subscriptionId: subscription3, target: { kind: 'Scene', sceneId: guestScene } });
  assert.equal((await secondJoin).state, 'recovering');
  await realtime.close();
});

test('TD-2095: a join before the connection is established rejects with connection_not_ready', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  await assert.rejects(realtime.join(binding.modules.drive, { sceneId: scene }), connectionNotReady('join'));
  assert.equal(FakeWebSocket.instances.length, 0);
  await realtime.close();
});

test('TD-2095: leave sends the Leave frame while another multiplexed subscription awaits its first snapshot', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const first = await joinRealtime(realtime, binding, socket);
  socket.receive(snapshotFrame(subscription));
  await Promise.resolve();
  const secondJoin = realtime.join(binding.modules.drive, { sceneId: guestScene });
  const secondFrame = socket.sent.at(-1);
  socket.receive({ type: 'Joined', requestId: secondFrame.requestId, subscriptionId: subscription2, target: { kind: 'Scene', sceneId: guestScene } });
  const second = await secondJoin;
  assert.equal(realtime.state.status, 'recovering');

  const leaving = first.leave();
  const leaveFrame = socket.sent.at(-1);
  assert.equal(leaveFrame.type, 'Leave', 'the server still holds the subscription, so it must hear about the leave');
  assert.equal(leaveFrame.subscriptionId, subscription);
  socket.receive({ type: 'Left', requestId: leaveFrame.requestId, subscriptionId: subscription });
  await leaving;
  assert.equal(first.state, 'stale');
  assert.equal(second.state, 'recovering');
  assert.equal(realtime.state.status, 'recovering');
  socket.receive(snapshotFrame(subscription2, '2'));
  await Promise.resolve();
  assert.equal(realtime.state.status, 'live');
  await realtime.close();
});

test('TD-2095: leave while the socket is gone stays local and sends no Leave frame', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const first = await joinRealtime(realtime, binding, socket);
  socket.receive(snapshotFrame(subscription));
  await Promise.resolve();
  socket.close(1006, 'network lost');
  assert.equal(realtime.state.status, 'recovering');
  const framesBefore = socket.sent.length;

  await first.leave();
  assert.equal(first.state, 'stale');
  assert.equal(socket.sent.length, framesBefore, 'the server dropped the subscription with the socket');
  await realtime.close();
});

test('Stale and Mismatch ACK results stay typed without invalidating the current snapshot', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  socket.receive({ type: 'Snapshot', subscriptionId: subscription, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '4', payload: { value: '4' } });
  await Promise.resolve();
  const initialSnapshot = joined.snapshot;
  const initialJoinCount = socket.sent.filter((frame) => frame.type === 'Join').length;

  const stale = joined.input.send({ x: 1 });
  const staleFrame = socket.sent.at(-1);
  socket.receive({ type: 'Ack', requestId: staleFrame.requestId, inputSeq: staleFrame.inputSeq, status: RealtimeAckStatus.Stale, revision: '4' });
  assert.deepEqual(await stale, { status: RealtimeAckStatus.Stale, inputSeq: 1n, revision: 4n });
  assert.equal(joined.state, 'live');
  assert.deepEqual(joined.snapshot, initialSnapshot);
  assert.equal(socket.sent.filter((frame) => frame.type === 'Join').length, initialJoinCount);

  const mismatch = joined.input.send({ x: 2 });
  const mismatchFrame = socket.sent.at(-1);
  socket.receive({ type: 'Ack', requestId: mismatchFrame.requestId, inputSeq: mismatchFrame.inputSeq, status: RealtimeAckStatus.Mismatch, revision: '4' });
  assert.deepEqual(await mismatch, { status: RealtimeAckStatus.Mismatch, inputSeq: 2n, revision: 4n });
  assert.equal(joined.state, 'live');
  assert.deepEqual(joined.snapshot, initialSnapshot);
  assert.equal(socket.sent.filter((frame) => frame.type === 'Join').length, initialJoinCount);
  await realtime.close();
});

test('signal size and socket buffer limits are visible drops; strict input size is rejected', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  socket.receive({ type: 'Snapshot', subscriptionId: subscription, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '1', payload: { value: '1' } });
  await Promise.resolve();
  assert.deepEqual(await joined.signal.send(binding.modules.drive.signals.horn, 'x'.repeat(4096)), { status: 'dropped', reason: 'backpressure' });
  socket.bufferedAmount = MAX_REALTIME_BUFFER_BYTES;
  assert.deepEqual(await joined.signal.send(binding.modules.drive.signals.horn, 'ok'), { status: 'dropped', reason: 'backpressure' });
  socket.bufferedAmount = 0;
  await realtime.close();

  const tinyBinding = createPluginBinding(artifact({ inputMaxBytes: 1 }));
  const tinyRealtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const tinySocket = await openRealtime(tinyRealtime);
  const tinyJoined = await joinRealtime(tinyRealtime, tinyBinding, tinySocket, { sceneId: scene }, subscription3);
  tinySocket.receive({ type: 'Snapshot', subscriptionId: subscription3, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision: '1', payload: { value: '1' } });
  await Promise.resolve();
  await assert.rejects(tinyJoined.input.send({ x: 1 }), (error) => error instanceof CrxError && error.kind === ErrorKind.Contract);
  await tinyRealtime.close();
});

test('durable recovery delivers ordered events directly, deduplicates IDs and tolerates undelivered foreign sequences', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact({ event: true }));
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  const events = [];
  joined.on(binding.modules.drive.events.changed, (value, meta) => events.push({ value, meta }));
  socket.receive({ type: 'DurableRecovery', subscriptionId: subscription, cursor, barrierSequence: '1', coveredEventIds: [event1] });
  socket.receive({ type: 'DurableEvent', subscriptionId: subscription, streamId: 'arena-stream', sequence: '1', eventId: event1, messageType: 'arena.drive.changed', schemaVersion: 1, cursor, payload: { value: '1' } });
  socket.receive({ type: 'DurableEvent', subscriptionId: subscription, streamId: 'arena-stream', sequence: '2', eventId: event2, messageType: 'arena.drive.changed', schemaVersion: 1, cursor: cursor, payload: { value: '2' } });
  socket.receive({ type: 'DurableEvent', subscriptionId: subscription, streamId: 'arena-stream', sequence: '2', eventId: event2, messageType: 'arena.drive.changed', schemaVersion: 1, cursor, payload: { value: '2' } });
  socket.receive({ type: 'DurableEvent', subscriptionId: subscription, streamId: 'arena-stream', sequence: '3', eventId: event3, messageType: 'arena.drive.changed', schemaVersion: 1, cursor, payload: { value: '3' } });
  assert.deepEqual(events.map(({ value }) => value.value), [2n, 3n]);
  assert.equal(events[0].meta.event.sequence, 2n);
  assert.equal(joined.cursor, cursor);
  const joinCount = socket.sent.filter((frame) => frame.type === 'Join').length;
  // The host forwards only declared message types (Open Play CHG-0456), so
  // sequence 4 belonged to another module and is legitimately never delivered.
  const skippedCursor = '00000000-0000-0000-0000-00000000000f';
  socket.receive({ type: 'DurableEvent', subscriptionId: subscription, streamId: 'arena-stream', sequence: '5', eventId: '00000000-0000-0000-0000-00000000000e', messageType: 'arena.drive.changed', schemaVersion: 1, cursor: skippedCursor, payload: { value: '5' } });
  assert.deepEqual(events.map(({ value }) => value.value), [2n, 3n, 5n]);
  assert.equal(events[2].meta.event.sequence, 5n);
  assert.equal(joined.cursor, skippedCursor);
  assert.equal(joined.state, 'live');
  assert.equal(socket.sent.filter((frame) => frame.type === 'Join').length, joinCount);
  // A sequence behind the delivered one is a replay and never re-delivered.
  socket.receive({ type: 'DurableEvent', subscriptionId: subscription, streamId: 'arena-stream', sequence: '4', eventId: '00000000-0000-0000-0000-000000000010', messageType: 'arena.drive.changed', schemaVersion: 1, cursor, payload: { value: '4' } });
  assert.deepEqual(events.map(({ value }) => value.value), [2n, 3n, 5n]);
  assert.equal(joined.cursor, skippedCursor);
  assert.equal(realtime.state.status, 'live');
  // A different durable stream still cannot be stitched onto this cursor.
  socket.receive({ type: 'DurableEvent', subscriptionId: subscription, streamId: 'other-stream', sequence: '6', eventId: '00000000-0000-0000-0000-000000000011', messageType: 'arena.drive.changed', schemaVersion: 1, cursor, payload: { value: '6' } });
  const resync = socket.sent.at(-1);
  assert.equal(resync.type, 'Join');
  assert.equal(Object.hasOwn(resync, 'cursor'), false);
  assert.equal(joined.state, 'recovering');
  await realtime.close();
});

test('actor-safe plugin recovery snapshot is validated separately from module state', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  const stateMessages = [];
  joined.on(binding.modules.drive.state, (value) => stateMessages.push(value));
  socket.receive({
    type: 'DurableRecovery',
    subscriptionId: subscription,
    cursor,
    barrierSequence: '0',
    coveredEventIds: [],
    snapshot: {
      stream_id: 'arena',
      records: [{ record_type: 'driver', record_id: 'player-self', version: '1', schema_version: 1, state: { value: '99' } }],
    },
  });
  assert.equal(realtime.state.status, 'live');
  assert.equal(joined.state, 'live');
  assert.equal(joined.cursor, cursor);
  assert.equal(joined.recovery.cursor, cursor);
  assert.equal(joined.recovery.barrierSequence, 0n);
  assert.equal(joined.recovery.snapshot.streamId, 'arena');
  assert.equal(joined.recovery.snapshot.records[0].recordType, 'driver');
  assert.equal(joined.recovery.snapshot.records[0].version, 1n);
  assert.equal(joined.recovery.snapshot.records[0].state.value, '99');
  assert.deepEqual(stateMessages, []);
  await realtime.close();
});

test('native MessageEvent inherited data property is accepted', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const connecting = realtime.connect();
  await tick();
  const socket = FakeWebSocket.instances.at(-1);
  assert.ok(socket);
  socket.open();
  const nativeLikeEvent = Object.create({
    data: JSON.stringify({ type: 'Ready', protocolVersion: 1, connectionId: connection, playerId: player, sessionEpoch: '7', authorityGeneration: '3' }),
  });
  socket.onmessage?.(nativeLikeEvent);
  await connecting;
  assert.equal(realtime.state.status, 'ready');
  await realtime.close();
});

const driveSnapshot = (subscriptionId, revision, value = revision) => ({ type: 'Snapshot', subscriptionId, resourceId: player, messageType: 'arena.drive.state', schemaVersion: 1, streamEpoch: '1', revision, payload: { value } });

test('late frames for a left subscription are ignored for 30 s while unknown subscription ids still fail closed', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact({ event: true }));
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch, { clock }), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  socket.receive(driveSnapshot(subscription, '1'));
  await Promise.resolve();
  const leaving = joined.leave();
  const leaveFrame = socket.sent.at(-1);
  assert.equal(leaveFrame.type, 'Leave');
  socket.receive({ type: 'Left', requestId: leaveFrame.requestId, subscriptionId: subscription });
  await leaving;
  assert.equal(joined.state, 'stale');
  socket.receive(driveSnapshot(subscription, '2'));
  socket.receive({ type: 'Event', subscriptionId: subscription, messageType: 'arena.drive.changed', schemaVersion: 1, payload: { value: '3' } });
  socket.receive({ type: 'DurableRecovery', subscriptionId: subscription, cursor, barrierSequence: '0', coveredEventIds: [] });
  socket.receive({ type: 'DurableEvent', subscriptionId: subscription, streamId: 'arena-stream', sequence: '1', eventId: event1, messageType: 'arena.drive.changed', schemaVersion: 1, cursor, payload: { value: '4' } });
  assert.equal(realtime.state.status, 'ready');
  assert.equal(joined.state, 'stale');
  clock.advance(30_001);
  socket.receive(driveSnapshot(subscription, '5'));
  assert.equal(realtime.state.status, 'upgradeRequired');
  await realtime.close();

  const unknownRealtime = new RealtimeClient({ ...realtimeOptions(current, fetch, { clock }), autoReconnect: false });
  const unknownSocket = await openRealtime(unknownRealtime);
  await joinRealtime(unknownRealtime, binding, unknownSocket);
  unknownSocket.receive(driveSnapshot(subscription3, '1'));
  assert.equal(unknownRealtime.state.status, 'upgradeRequired');
  await unknownRealtime.close();
});

test('protocol failure marks every subscription stale and closes with a browser-valid 4002 code', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const first = await joinRealtime(realtime, binding, socket);
  socket.receive(driveSnapshot(subscription, '1'));
  const secondScene = '77777777-7777-4777-8777-777777777777';
  const second = await joinRealtime(realtime, binding, socket, { sceneId: secondScene }, subscription2);
  socket.receive(driveSnapshot(subscription2, '1'));
  await Promise.resolve();
  assert.equal(first.state, 'live');
  assert.equal(second.state, 'live');
  socket.receive({ type: 'NotAServerFrame' });
  assert.equal(realtime.state.status, 'upgradeRequired');
  assert.equal(first.state, 'stale');
  assert.equal(second.state, 'stale');
  assert.equal(socket.closeCode, 4002);
  assert.equal(socket.closeReason, 'protocol');
  assert.ok(browserCloseCode(socket.closeCode));
  await assert.rejects(first.input.send({ x: 1 }), (error) => error instanceof CrxError && error.kind === ErrorKind.Disposed);
  await realtime.close();
});

test('realtime never asks a browser socket to close with 1002 or 1011', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const unsupported = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const unsupportedSocket = await openRealtime(unsupported);
  unsupportedSocket.receive({ type: 'Error', code: 'UnsupportedProtocol', retryable: false });
  assert.equal(unsupported.state.status, 'upgradeRequired');
  assert.equal(unsupportedSocket.closeCode, 4002);
  await unsupported.close();

  const broken = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const brokenSocket = await openRealtime(broken);
  brokenSocket.onerror?.({});
  assert.equal(brokenSocket.closeCode, 4011);
  assert.ok(browserCloseCode(brokenSocket.closeCode));
  await broken.close();
});

test('durable events declared under module signals are delivered', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact({ event: true }));
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  const horns = [];
  joined.on(binding.modules.drive.signals.horn, (value, meta) => horns.push({ value, meta }));
  socket.receive({ type: 'DurableRecovery', subscriptionId: subscription, cursor, barrierSequence: '0', coveredEventIds: [] });
  socket.receive({ type: 'DurableEvent', subscriptionId: subscription, streamId: 'arena', sequence: '1', eventId: event1, messageType: 'arena.drive.horn', schemaVersion: 1, cursor, payload: 'beep' });
  assert.equal(realtime.state.status, 'live');
  assert.deepEqual(horns.map(({ value }) => value), ['beep']);
  assert.equal(horns[0].meta.event.sequence, 1n);
  await realtime.close();
});

test('the first input after a re-join restarts at inputSeq 1 because the host owns the sequence base', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  socket.receive(driveSnapshot(subscription, '1'));
  await Promise.resolve();
  for (const expected of ['1', '2']) {
    const input = joined.input.send({ x: Number(expected) });
    const frame = socket.sent.at(-1);
    assert.equal(frame.inputSeq, expected);
    socket.receive({ type: 'Ack', requestId: frame.requestId, inputSeq: frame.inputSeq, status: RealtimeAckStatus.Applied, revision: expected });
    await input;
  }
  const resuming = joined.resume();
  const rejoin = socket.sent.at(-1);
  assert.equal(rejoin.type, 'Join');
  socket.receive({ type: 'Joined', requestId: rejoin.requestId, subscriptionId: subscription2, target: { kind: 'Scene', sceneId: scene } });
  await tick();
  socket.receive(driveSnapshot(subscription2, '3'));
  await resuming;
  const input = joined.input.send({ x: 9 });
  const frame = socket.sent.at(-1);
  assert.equal(frame.type, 'Input');
  assert.equal(frame.subscriptionId, subscription2);
  assert.equal(frame.inputSeq, '1');
  socket.receive({ type: 'Ack', requestId: frame.requestId, inputSeq: '1', status: RealtimeAckStatus.Applied, revision: '4' });
  assert.deepEqual(await input, { status: RealtimeAckStatus.Applied, inputSeq: 1n, revision: 4n });
  await realtime.close();
});

test('Ack revision null is absent while a null required counter still fails closed', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  socket.receive(driveSnapshot(subscription, '1'));
  await Promise.resolve();
  const stale = joined.input.send({ x: 1 });
  const staleFrame = socket.sent.at(-1);
  socket.receive({ type: 'Ack', requestId: staleFrame.requestId, inputSeq: staleFrame.inputSeq, status: RealtimeAckStatus.Stale, revision: null });
  assert.deepEqual(await stale, { status: RealtimeAckStatus.Stale, inputSeq: 1n, revision: null });
  assert.equal(realtime.state.status, 'live');
  const broken = joined.input.send({ x: 2 });
  const brokenFrame = socket.sent.at(-1);
  socket.receive({ type: 'Ack', requestId: brokenFrame.requestId, inputSeq: null, status: RealtimeAckStatus.Applied });
  await assert.rejects(broken);
  assert.equal(realtime.state.status, 'upgradeRequired');
  await realtime.close();
});

// Open Play SPEC-0146: strict input pipelining (pencere, istemci token bucket'ı, epoch'lu resync).
const isBackpressure = (error) => error instanceof CrxError && error.kind === ErrorKind.Backpressure;
const inputFrames = (socket) => socket.sent.filter((frame) => frame.type === 'Input');
const joinCount = (socket) => socket.sent.filter((frame) => frame.type === 'Join').length;
const inputAck = (frame, status = RealtimeAckStatus.Applied, revision = frame.inputSeq) => ({
  type: 'Ack', requestId: frame.requestId, inputSeq: frame.inputSeq, status, ...(revision === null ? {} : { revision }),
});

async function liveDrive(extra = {}, artifactOptions = {}) {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact(artifactOptions));
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false, clock, ...extra });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  socket.receive(driveSnapshot(subscription, '1'));
  await Promise.resolve();
  assert.equal(joined.state, 'live');
  return { clock, realtime, socket, joined };
}

/** Input'u yollar ve frame gerçekten yazıldıysa hemen Applied ACK'ler; pencereyi testten çıkarır. */
function sendAndAck(socket, joined, x) {
  const before = inputFrames(socket).length;
  const result = joined.input.send({ x });
  const frames = inputFrames(socket);
  if (frames.length > before) socket.receive(inputAck(frames.at(-1)));
  return result;
}

async function completeResync(socket, joined, subscriptionId, revision = '1') {
  const resync = socket.sent.filter((frame) => frame.type === 'Join').at(-1);
  assert.equal(Object.hasOwn(resync, 'cursor'), false);
  socket.receive({ type: 'Joined', requestId: resync.requestId, subscriptionId, target: { kind: 'Scene', sceneId: scene } });
  await tick();
  assert.equal(joined.state, 'recovering');
  socket.receive(driveSnapshot(subscriptionId, revision));
  await Promise.resolve();
  assert.equal(joined.state, 'live');
}

test('pipelining keeps four strict inputs in flight and rejects the fifth with Backpressure without consuming an inputSeq', async () => {
  const { realtime, socket, joined } = await liveDrive();
  const inFlight = [1, 2, 3, 4].map((x) => joined.input.send({ x }));
  const frames = inputFrames(socket);
  assert.deepEqual(frames.map((frame) => frame.inputSeq), ['1', '2', '3', '4']);
  const refused = [joined.input.send({ x: 5 }), joined.input.send({ x: 5 })];
  assert.equal(inputFrames(socket).length, 4);
  for (const attempt of refused) await assert.rejects(attempt, isBackpressure);
  socket.receive(inputAck(frames[0]));
  assert.equal((await inFlight[0]).inputSeq, 1n);
  const fifth = joined.input.send({ x: 5 });
  const fifthFrame = inputFrames(socket).at(-1);
  assert.equal(fifthFrame.inputSeq, '5');
  for (const frame of [...frames.slice(1), fifthFrame]) socket.receive(inputAck(frame));
  assert.deepEqual((await Promise.all([...inFlight, fifth])).map((result) => result.inputSeq), [1n, 2n, 3n, 4n, 5n]);
  assert.equal(joined.state, 'live');
  await realtime.close();
});

test('pipelined ACKs arriving in order resolve the matching inputs with their own sequence and revision', async () => {
  const { realtime, socket, joined } = await liveDrive();
  const sends = [11, 12, 13, 14].map((x) => joined.input.send({ x }));
  const frames = inputFrames(socket);
  assert.deepEqual(frames.map((frame) => frame.payload), [{ x: 11 }, { x: 12 }, { x: 13 }, { x: 14 }]);
  frames.forEach((frame, index) => socket.receive(inputAck(frame, RealtimeAckStatus.Applied, String(20 + index))));
  assert.deepEqual(await Promise.all(sends), [1n, 2n, 3n, 4n].map((inputSeq, index) => ({ status: RealtimeAckStatus.Applied, inputSeq, revision: BigInt(20 + index) })));
  assert.equal(joined.state, 'live');
  assert.equal(joinCount(socket), 1);
  await realtime.close();
});

test('an input rejected mid-pipeline turns the gap ACKs into exactly one full resync and never fences stale', async () => {
  const { realtime, socket, joined } = await liveDrive();
  const sends = [1, 2, 3, 4].map((x) => joined.input.send({ x }));
  const frames = inputFrames(socket);
  socket.receive(inputAck(frames[0], RealtimeAckStatus.Applied, '2'));
  // Sunucu RateLimited → CapacityExceeded; CAS öncesi ret, tek başına resync tetiklemez (D4).
  socket.receive({ type: 'Error', requestId: frames[1].requestId, code: 'CapacityExceeded', retryable: true });
  await assert.rejects(sends[1], isBackpressure);
  assert.equal(joined.state, 'live');
  assert.equal(joinCount(socket), 1);
  socket.receive(inputAck(frames[2], RealtimeAckStatus.ResyncRequired, null));
  assert.equal(joined.state, 'recovering');
  assert.equal(joinCount(socket), 2);
  socket.receive(inputAck(frames[3], RealtimeAckStatus.ResyncRequired, null));
  assert.equal(joined.state, 'recovering');
  assert.equal(joinCount(socket), 2);
  assert.deepEqual((await Promise.all([sends[0], sends[2], sends[3]])).map((result) => result.status),
    [RealtimeAckStatus.Applied, RealtimeAckStatus.ResyncRequired, RealtimeAckStatus.ResyncRequired]);
  await completeResync(socket, joined, subscription2);
  assert.equal(joinCount(socket), 2);
  const next = joined.input.send({ x: 5 });
  const nextFrame = inputFrames(socket).at(-1);
  assert.equal(nextFrame.subscriptionId, subscription2);
  assert.equal(nextFrame.inputSeq, '1');
  socket.receive(inputAck(nextFrame));
  assert.equal((await next).status, RealtimeAckStatus.Applied);
  assert.equal(joined.state, 'live');
  await realtime.close();
});

test('three ResyncRequired ACKs for one sequence gap start exactly one resync Join', async () => {
  const { realtime, socket, joined } = await liveDrive();
  const sends = [1, 2, 3, 4].map((x) => joined.input.send({ x }));
  const frames = inputFrames(socket);
  socket.receive(inputAck(frames[0]));
  for (const frame of frames.slice(1)) socket.receive(inputAck(frame, RealtimeAckStatus.ResyncRequired, null));
  assert.deepEqual((await Promise.all(sends)).map((result) => result.status),
    [RealtimeAckStatus.Applied, RealtimeAckStatus.ResyncRequired, RealtimeAckStatus.ResyncRequired, RealtimeAckStatus.ResyncRequired]);
  assert.equal(joined.state, 'recovering');
  assert.equal(joinCount(socket), 2);
  await completeResync(socket, joined, subscription2);
  assert.equal(joinCount(socket), 2);
  await realtime.close();
});

test('a correlated ResyncRequired Error for an input sent before the resync does not start a second resync', async () => {
  const { realtime, socket, joined } = await liveDrive();
  const sends = [1, 2, 3].map((x) => joined.input.send({ x }));
  const frames = inputFrames(socket);
  socket.receive(inputAck(frames[0], RealtimeAckStatus.ResyncRequired, null));
  assert.equal(joinCount(socket), 2);
  socket.receive({ type: 'Error', requestId: frames[1].requestId, code: 'ResyncRequired', retryable: false });
  await assert.rejects(sends[1], (error) => error instanceof CrxError && error.kind === ErrorKind.Realtime);
  assert.equal(joined.state, 'recovering');
  assert.equal(joinCount(socket), 2);
  socket.receive(inputAck(frames[2], RealtimeAckStatus.ResyncRequired, null));
  assert.equal((await sends[2]).status, RealtimeAckStatus.ResyncRequired);
  assert.equal(joinCount(socket), 2);
  await completeResync(socket, joined, subscription2);
  await realtime.close();
});

test('a ResyncRequired ACK for an input sent before a re-join does not resync the re-joined subscription', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact({ includeState: false }));
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false, clock: new FakeClock() });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  assert.equal(joined.state, 'live');
  // State'siz modül rejoin sırasında `live` kalır; Joined'dan önce eski subscription'a input gidebilir.
  const resuming = joined.resume();
  const rejoin = socket.sent.at(-1);
  assert.equal(rejoin.type, 'Join');
  const early = joined.input.send({ x: 1 });
  const earlyFrame = inputFrames(socket).at(-1);
  assert.equal(earlyFrame.subscriptionId, subscription);
  socket.receive({ type: 'Joined', requestId: rejoin.requestId, subscriptionId: subscription2, target: { kind: 'Scene', sceneId: scene } });
  await resuming;
  socket.receive(inputAck(earlyFrame, RealtimeAckStatus.ResyncRequired, null));
  assert.equal((await early).status, RealtimeAckStatus.ResyncRequired);
  assert.equal(joinCount(socket), 2);
  assert.equal(joined.state, 'live');
  await realtime.close();
});

test('client input token bucket follows descriptor rate and burst on the injected clock and refills on join', async () => {
  const { clock, realtime, socket, joined } = await liveDrive({}, { inputLimits: { ratePerSecond: 20, burst: 40 } });
  // Kapasite = max(1, 40 - ceil(20 / 2)) = 30; dolum 20 token/s = 50 ms'de bir token.
  for (let x = 1; x <= 30; x++) assert.equal((await sendAndAck(socket, joined, x)).inputSeq, BigInt(x));
  await assert.rejects(sendAndAck(socket, joined, 31), isBackpressure);
  clock.advance(49);
  await assert.rejects(sendAndAck(socket, joined, 31), isBackpressure);
  assert.equal(inputFrames(socket).length, 30);
  clock.advance(1);
  assert.equal((await sendAndAck(socket, joined, 31)).inputSeq, 31n);
  await assert.rejects(sendAndAck(socket, joined, 32), isBackpressure);

  const resuming = joined.resume();
  const rejoin = socket.sent.at(-1);
  assert.equal(rejoin.type, 'Join');
  socket.receive({ type: 'Joined', requestId: rejoin.requestId, subscriptionId: subscription2, target: { kind: 'Scene', sceneId: scene } });
  await tick();
  socket.receive(driveSnapshot(subscription2, '2'));
  await resuming;
  assert.equal(joined.state, 'live');
  for (let x = 1; x <= 30; x++) assert.equal((await sendAndAck(socket, joined, x)).inputSeq, BigInt(x));
  await assert.rejects(sendAndAck(socket, joined, 31), isBackpressure);
  await realtime.close();
});

test('a descriptor without rate metadata has no client bucket and only the pipelining window applies', async () => {
  const { realtime, socket, joined } = await liveDrive();
  for (let x = 1; x <= 100; x++) assert.equal((await sendAndAck(socket, joined, x)).inputSeq, BigInt(x));
  await realtime.close();
});

test('maxPendingInputs accepts integers 1..32, rejects other values, and 1 restores one unresolved input', async () => {
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  for (const maxPendingInputs of [0, MAX_REALTIME_PENDING_INPUTS + 1, 1.5, -1, Number.NaN, '4']) {
    assert.throws(() => new RealtimeClient({ ...realtimeOptions(current, fetch), maxPendingInputs }),
      (error) => error instanceof CrxError && error.kind === ErrorKind.Configuration);
  }
  assert.equal(MAX_REALTIME_PENDING_INPUTS, 32);
  for (const maxPendingInputs of [1, MAX_REALTIME_PENDING_INPUTS]) new RealtimeClient({ ...realtimeOptions(current, fetch), maxPendingInputs }).dispose();

  const { realtime, socket, joined } = await liveDrive({ maxPendingInputs: 1 });
  const first = joined.input.send({ x: 1 });
  const refused = joined.input.send({ x: 2 });
  assert.equal(inputFrames(socket).length, 1);
  await assert.rejects(refused, isBackpressure);
  socket.receive(inputAck(inputFrames(socket)[0]));
  await first;
  const second = joined.input.send({ x: 2 });
  const secondFrame = inputFrames(socket).at(-1);
  assert.equal(secondFrame.inputSeq, '2');
  socket.receive(inputAck(secondFrame));
  await second;
  await realtime.close();

  const wide = await liveDrive({ maxPendingInputs: 8 });
  const eight = Array.from({ length: 8 }, (_, index) => wide.joined.input.send({ x: index }));
  const ninth = wide.joined.input.send({ x: 8 });
  assert.equal(inputFrames(wide.socket).length, 8);
  await assert.rejects(ninth, isBackpressure);
  for (const frame of inputFrames(wide.socket)) wide.socket.receive(inputAck(frame));
  assert.equal((await Promise.all(eight)).length, 8);
  await wide.realtime.close();
});

test('the descriptor burst caps the effective pipelining window', async () => {
  const { realtime, socket, joined } = await liveDrive({}, { inputLimits: { burst: 2 } });
  const sends = [1, 2].map((x) => joined.input.send({ x }));
  const third = joined.input.send({ x: 3 });
  assert.deepEqual(inputFrames(socket).map((frame) => frame.inputSeq), ['1', '2']);
  await assert.rejects(third, isBackpressure);
  for (const frame of inputFrames(socket)) socket.receive(inputAck(frame));
  await Promise.all(sends);
  await realtime.close();
});

test('malformed input rate metadata on a hand-built module fails closed with Contract and sends nothing', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const drive = createPluginBinding(artifact()).modules.drive;
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false, clock: new FakeClock() });
  const socket = await openRealtime(realtime);
  const malformed = [{ burst: 0 }, { burst: '40' }, { ratePerSecond: 0, burst: 40 }, { ratePerSecond: 1.5, burst: 40 }, { ratePerSecond: Number.NaN, burst: 40 }];
  for (const [index, limits] of malformed.entries()) {
    const module = { ...drive, input: { ...drive.input, ...limits } };
    const joining = realtime.join(module, { sceneId: scene });
    const joinFrame = socket.sent.at(-1);
    const subscriptionId = `00000000-0000-0000-0000-0000000001${String(index).padStart(2, '0')}`;
    socket.receive({ type: 'Joined', requestId: joinFrame.requestId, subscriptionId, target: { kind: 'Scene', sceneId: scene } });
    const joined = await joining;
    socket.receive(driveSnapshot(subscriptionId, '1'));
    await Promise.resolve();
    assert.equal(joined.state, 'live');
    const refused = joined.input.send({ x: 1 });
    assert.equal(inputFrames(socket).length, 0);
    await assert.rejects(refused, (error) => error instanceof CrxError && error.kind === ErrorKind.Contract);
  }
  await realtime.close();
});

test('a 150 ms RTT link sustains a 20 Hz strict input loop with the default window but not with a window of one', async () => {
  const simulate = async (extra) => {
    const { clock, realtime, socket, joined } = await liveDrive(extra, { inputLimits: { ratePerSecond: 20, burst: 40 } });
    const outcomes = [];
    let acked = 0;
    for (let step = 0; step < 100; step++) {
      if (step > 0) clock.advance(50);
      const before = inputFrames(socket).length;
      const sending = joined.input.send({ x: step });
      const frames = inputFrames(socket);
      if (frames.length > before) {
        const frame = frames.at(-1);
        clock.setTimeout(() => { acked++; socket.receive(inputAck(frame)); }, 150);
      }
      outcomes.push(sending.then((result) => result.status, (error) => (isBackpressure(error) ? 'backpressure' : error)));
    }
    clock.advance(50);
    const ackedWithinFiveSeconds = acked;
    clock.advance(150);
    const results = await Promise.all(outcomes);
    await realtime.close();
    return {
      ackedWithinFiveSeconds,
      applied: results.filter((status) => status === RealtimeAckStatus.Applied).length,
      backpressure: results.filter((status) => status === 'backpressure').length,
    };
  };
  const pipelined = await simulate({});
  assert.ok(pipelined.ackedWithinFiveSeconds >= 95, `pipelined ${pipelined.ackedWithinFiveSeconds} ACK / 5 s`);
  assert.equal(pipelined.applied, 100);
  assert.equal(pipelined.backpressure, 0);
  const single = await simulate({ maxPendingInputs: 1 });
  assert.ok(single.ackedWithinFiveSeconds <= 34, `single ${single.ackedWithinFiveSeconds} ACK / 5 s`);
  assert.equal(single.applied + single.backpressure, 100);
});

test('client input token bucket re-anchors when the clock steps back and keeps refilling at the descriptor rate', async () => {
  const { clock, realtime, socket, joined } = await liveDrive({}, { inputLimits: { ratePerSecond: 20, burst: 40 } });
  for (let x = 1; x <= 30; x++) await sendAndAck(socket, joined, x);
  await assert.rejects(sendAndAck(socket, joined, 31), isBackpressure);
  // Varsayılan saat `Date.now()`'dır; NTP düzeltmesi onu geri alabilir. Geri adım dolum üretmez ama dolumu da dondurmaz.
  clock.time -= 5 * 60_000;
  await assert.rejects(sendAndAck(socket, joined, 31), isBackpressure);
  clock.advance(49);
  await assert.rejects(sendAndAck(socket, joined, 31), isBackpressure);
  clock.advance(1);
  assert.equal((await sendAndAck(socket, joined, 31)).inputSeq, 31n);
  await assert.rejects(sendAndAck(socket, joined, 32), isBackpressure);
  clock.advance(50);
  assert.equal((await sendAndAck(socket, joined, 32)).inputSeq, 32n);
  assert.equal(inputFrames(socket).length, 32);
  await realtime.close();
});

test('an oversize or unencodable strict input fails with Contract and gives back its inputSeq and bucket token', async () => {
  const probe = await liveDrive();
  await sendAndAck(probe.socket, probe.joined, 1);
  const frameSize = JSON.stringify(inputFrames(probe.socket)[0]).length;
  await probe.realtime.close();
  // Kapasite max(1, 1 - ceil(1 / 2)) = 1 ve pencere 1: tek bir harcanmış token ya da sıra testi düşürür.
  const { clock, realtime, socket, joined } = await liveDrive({}, { inputMaxBytes: frameSize + 3, inputLimits: { ratePerSecond: 1, burst: 1 } });
  const isContract = (error) => error instanceof CrxError && error.kind === ErrorKind.Contract;
  await assert.rejects(joined.input.send({ x: 4294967295 }), isContract);
  await assert.rejects(joined.input.send({ x: -1 }), isContract);
  assert.equal(inputFrames(socket).length, 0);
  assert.equal((await sendAndAck(socket, joined, 2)).inputSeq, 1n);
  await assert.rejects(sendAndAck(socket, joined, 3), isBackpressure);
  clock.advance(1_000);
  assert.equal((await sendAndAck(socket, joined, 3)).inputSeq, 2n);
  assert.deepEqual(inputFrames(socket).map((frame) => frame.inputSeq), ['1', '2']);
  assert.equal(joinCount(socket), 1);
  assert.equal(joined.state, 'live');
  await realtime.close();
});

test('a socket buffer Backpressure or send error after the gate gives back the inputSeq and the bucket token', async () => {
  const { realtime, socket, joined } = await liveDrive({}, { inputLimits: { ratePerSecond: 20, burst: 40 } });
  // Kapasite 30; 28 gönderimden sonra bucket'ta tam iki token kalır.
  for (let x = 1; x <= 28; x++) assert.equal((await sendAndAck(socket, joined, x)).inputSeq, BigInt(x));
  socket.bufferedAmount = MAX_REALTIME_BUFFER_BYTES;
  await assert.rejects(joined.input.send({ x: 29 }), (error) => isBackpressure(error) && error.operation === 'input');
  socket.bufferedAmount = 0;
  socket.send = () => { throw new Error('socket send failed'); };
  await assert.rejects(joined.input.send({ x: 29 }), (error) => error instanceof CrxError && error.kind === ErrorKind.Realtime);
  delete socket.send;
  assert.equal(inputFrames(socket).length, 28);
  assert.equal((await sendAndAck(socket, joined, 29)).inputSeq, 29n);
  assert.equal((await sendAndAck(socket, joined, 30)).inputSeq, 30n);
  await assert.rejects(sendAndAck(socket, joined, 31), isBackpressure);
  assert.deepEqual(inputFrames(socket).slice(-2).map((frame) => frame.inputSeq), ['29', '30']);
  assert.equal(joinCount(socket), 1);
  assert.equal(joined.state, 'live');
  await realtime.close();
});

const pluginRejection = { code: 'unprocessable', message: 'plugin command rejected', retryable: false, requestId: 'req-7f3a', reason: 'insufficient_balance' };

test('plugin HTTP rejection exposes the safe envelope code and reason without the message', async () => {
  const bodies = [
    { response: () => jsonResponse(pluginRejection, 422), code: 'unprocessable', reason: 'insufficient_balance' },
    { response: () => jsonResponse({ ...pluginRejection, reason: 'not safe metadata' }, 422), code: 'unprocessable', reason: null },
    { response: () => jsonResponse({ ...pluginRejection, padding: 'x'.repeat(5000) }, 422), code: null, reason: null },
    { response: () => new Response(JSON.stringify(pluginRejection), { status: 422, headers: { 'content-type': 'text/plain' } }), code: null, reason: null },
    { response: () => new Response('{broken', { status: 422, headers: { 'content-type': 'application/json' } }), code: null, reason: null },
  ];
  for (const current of bodies) {
    const fetch = async (url) => {
      const path = new URL(url).pathname;
      if (path === '/v1/auth/session') return jsonResponse({ environment_id: env, player_id: player, session_id: session });
      if (path === '/v1/auth/csrf') return jsonResponse({ token: 'csrf' }, 200, { 'x-csrf-token': 'csrf' });
      if (path === '/v1/arena/complete') return current.response();
      throw new Error(`unexpected path: ${path}`);
    };
    const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch });
    await client.session.restore();
    const handle = await client.plugin(commandBinding()).commands.complete.prepare({ x: 1 });
    await assert.rejects(handle.send(), (error) => {
      assert.ok(error instanceof CrxError);
      assert.equal(error.kind, ErrorKind.Http);
      assert.equal(error.status, 422);
      assert.equal(error.code, current.code);
      assert.equal(error.reason, current.reason);
      assert.equal(error.toJSON().reason, current.reason);
      assert.ok(!JSON.stringify(error).includes('plugin command rejected'));
      return true;
    });
    await client.dispose();
  }
});

test('realtime ticket rejection exposes the safe envelope code and reason', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ code: 'rate_limited', reason: 'too_many_tickets', message: 'slow down' }, 429);
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  await assert.rejects(realtime.connect(), (error) => {
    assert.ok(error instanceof CrxError);
    assert.equal(error.kind, ErrorKind.Http);
    assert.equal(error.status, 429);
    assert.equal(error.code, 'rate_limited');
    assert.equal(error.reason, 'too_many_tickets');
    return true;
  });
  await realtime.close();
});

test('session refresh retries exactly once with a fresh CSRF grant after a 403', async () => {
  let expectedCsrf = 'csrf-fresh';
  let refreshCalls = 0;
  let csrfCalls = 0;
  const fetch = async (url, options) => {
    const path = new URL(url).pathname;
    if (path === '/v1/auth/session') return jsonResponse({ environment_id: env, player_id: player, session_id: session }, 200, { 'x-csrf-token': 'csrf-stale' });
    if (path === '/v1/auth/csrf') { csrfCalls++; return jsonResponse({ token: expectedCsrf }, 200, { 'x-csrf-token': expectedCsrf }); }
    if (path === '/v1/auth/refresh') {
      refreshCalls++;
      if (options.headers.get('x-csrf-token') !== expectedCsrf) return jsonResponse({ code: 'csrf_rejected' }, 403);
      return jsonResponse(null, 204, { 'x-csrf-token': 'csrf-after-refresh' });
    }
    throw new Error(`unexpected path: ${path}`);
  };
  const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch });
  await client.session.restore();
  const state = await client.session.refresh();
  assert.equal(state.status, 'authenticated');
  assert.equal(refreshCalls, 2);
  assert.equal(csrfCalls, 1);
  await client.dispose();

  // A second 403 is not a stale grant; refresh stays reauthRequired after one retry.
  expectedCsrf = 'csrf-never-accepted';
  refreshCalls = 0;
  csrfCalls = 0;
  const rejecting = createPlayerClient({
    baseUrl: 'https://api.example.test',
    environmentId: env,
    fetch: async (url, options) => {
      const path = new URL(url).pathname;
      if (path === '/v1/auth/refresh') { refreshCalls++; return jsonResponse({ code: 'csrf_rejected' }, 403); }
      return fetch(url, options);
    },
  });
  await rejecting.session.restore();
  await assert.rejects(rejecting.session.refresh(), (error) => error instanceof CrxError && error.kind === ErrorKind.Auth && error.status === 403);
  assert.equal(rejecting.session.state.status, 'reauthRequired');
  assert.equal(refreshCalls, 2);
  assert.equal(csrfCalls, 1);
  await rejecting.dispose();
});

class FakeBroadcastChannel {
  static channels = [];
  static posts = 0;
  constructor(name) { this.name = name; this.closed = false; this.onmessage = null; FakeBroadcastChannel.channels.push(this); }
  postMessage(data) {
    if (this.closed) throw new Error('closed channel');
    FakeBroadcastChannel.posts++;
    for (const peer of FakeBroadcastChannel.channels) {
      if (peer !== this && peer.name === this.name && !peer.closed) queueMicrotask(() => peer.onmessage?.({ data }));
    }
  }
  close() { this.closed = true; }
}

test('csrf channel shares rotated tokens between same-origin clients so the other tab never sends a stale grant', async () => {
  const original = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = FakeBroadcastChannel;
  FakeBroadcastChannel.channels = [];
  FakeBroadcastChannel.posts = 0;
  try {
    let expectedCsrf = 'csrf-1';
    let rotation = 1;
    const forbidden = [];
    const commandTokens = [];
    let csrfCalls = 0;
    const fetch = async (url, options) => {
      const path = new URL(url).pathname;
      if (path === '/v1/auth/session') return jsonResponse({ environment_id: env, player_id: player, session_id: session }, 200, { 'x-csrf-token': expectedCsrf });
      if (path === '/v1/auth/csrf') { csrfCalls++; return jsonResponse({ token: expectedCsrf }, 200, { 'x-csrf-token': expectedCsrf }); }
      if (path === '/v1/arena/complete') {
        const token = options.headers.get('x-csrf-token');
        commandTokens.push(token);
        if (token !== expectedCsrf) { forbidden.push(token); return jsonResponse({ code: 'csrf_rejected' }, 403); }
        expectedCsrf = `csrf-${++rotation}`;
        return jsonResponse({ value: '1' }, 200, { 'x-csrf-token': expectedCsrf });
      }
      throw new Error(`unexpected path: ${path}`);
    };
    const options = { baseUrl: 'https://api.example.test', environmentId: env, fetch, csrf: { channel: true } };
    const tabA = createPlayerClient(options);
    const tabB = createPlayerClient(options);
    assert.deepEqual(FakeBroadcastChannel.channels.map(({ name }) => name), [`crx-csrf:https://api.example.test:${env}`, `crx-csrf:https://api.example.test:${env}`]);
    await tabA.session.restore();
    await tabB.session.restore();
    await tick();
    const commandsA = tabA.plugin(commandBinding()).commands;
    const commandsB = tabB.plugin(commandBinding()).commands;
    await (await commandsA.complete.prepare({ x: 1 })).send();
    await tick();
    await (await commandsB.complete.prepare({ x: 2 })).send();
    await tick();
    await (await commandsA.complete.prepare({ x: 3 })).send();
    assert.deepEqual(commandTokens, ['csrf-1', 'csrf-2', 'csrf-3']);
    assert.deepEqual(forbidden, []);
    assert.equal(csrfCalls, 0);
    // Adopted tokens are not re-broadcast, so two tabs cannot ping-pong forever.
    assert.ok(FakeBroadcastChannel.posts <= 6, `posts=${FakeBroadcastChannel.posts}`);
    await tabA.dispose();
    await tabB.dispose();
    assert.ok(FakeBroadcastChannel.channels.every(({ closed }) => closed));

    FakeBroadcastChannel.channels = [];
    const named = createPlayerClient({ ...options, csrf: { channel: 'game-csrf' } });
    const silent = createPlayerClient({ ...options, csrf: undefined });
    assert.deepEqual(FakeBroadcastChannel.channels.map(({ name }) => name), ['game-csrf']);
    await named.dispose();
    await silent.dispose();
    assert.throws(() => createPlayerClient({ ...options, csrf: { channel: '' } }), (error) => error instanceof CrxError && error.kind === ErrorKind.Configuration);
  } finally {
    globalThis.BroadcastChannel = original;
  }
});

// SPEC-0370 (Open Play SPEC-0147 D1): the realtime ticket shares the player's strict CSRF mutation lane.

function gate() {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
}

async function until(predicate, label, limit = 100) {
  for (let index = 0; index < limit && !predicate(); index++) await tick();
  assert.ok(predicate(), label);
}

/**
 * Strict CSRF'in tek çerez modelini taklit eden sahte API: sunucuda aynı anda tek geçerli token (CSRF çerezi) vardır.
 * Her grant ve her başarılı mutation/ticket rotasyonu çerezi değiştirir ve diğer bütün token'ları geçersiz kılar;
 * çereze uymayan token 403 alır ve rotasyon taşımaz. `sessionToken: null` oturum okumasında token başlığı göndermez.
 */
function strictCsrfApi({ sessionToken = 'csrf-1', cookie = 'csrf-1', ticketStatuses = [], profile = {} } = {}) {
  const api = {
    cookie,
    rotation: 1,
    csrfCalls: 0,
    calls: [],
    forbidden: [],
    gates: { ticket: [], command: [], csrf: [] },
    ticketStatuses: [...ticketStatuses],
  };
  const rotate = () => { api.cookie = `csrf-${++api.rotation}`; return api.cookie; };
  const kinds = { '/v1/realtime/tickets': 'ticket', '/v1/arena/complete': 'command', '/v1/auth/logout': 'logout' };
  api.fetch = async (url, options) => {
    const path = new URL(url).pathname;
    if (path === '/v1/auth/session') {
      return jsonResponse(
        { environmentId: env, playerId: player, sessionId: session, isGuest: false, activeOrganizationId: null, ...profile },
        200,
        sessionToken === null ? {} : { 'x-csrf-token': sessionToken },
      );
    }
    if (path === '/v1/auth/csrf') {
      api.csrfCalls++;
      const held = api.gates.csrf.shift();
      if (held) await held.promise;
      const token = rotate();
      return jsonResponse({ token }, 200, { 'x-csrf-token': token });
    }
    const kind = kinds[path];
    if (kind !== undefined) {
      const token = options.headers.get('x-csrf-token');
      api.calls.push({ kind, token });
      const held = api.gates[kind]?.shift();
      if (held) await held.promise;
      const forced = kind === 'ticket' ? api.ticketStatuses.shift() : undefined;
      if (forced !== undefined) return jsonResponse({ code: 'permission_denied' }, forced);
      if (token === null || token !== api.cookie) { api.forbidden.push({ kind, token }); return jsonResponse({ code: 'csrf_rejected' }, 403); }
      const rotated = rotate();
      if (kind === 'ticket') return jsonResponse({ ticket: 'one-use-ticket' }, 200, { 'x-csrf-token': rotated });
      if (kind === 'logout') return jsonResponse(null, 204, { 'x-csrf-token': rotated });
      return jsonResponse({ value: '1' }, 200, { 'x-csrf-token': rotated });
    }
    throw new Error(`unexpected path: ${path}`);
  };
  return api;
}

/**
 * Ada göre FIFO kilit; `auth-origin-*` adları tek şerittir (sekmeler arası Web Locks gibi). `hold()` şeridi test için
 * dışarıdan tutar ve bırakma fonksiyonunu döndürür.
 */
class FifoLock {
  crossTab = false;
  #tails = new Map();
  async runExclusive(name, callback) {
    const key = name.startsWith('auth-origin-') ? 'auth-origin' : name;
    const previous = this.#tails.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    this.#tails.set(key, current);
    await previous;
    try { return await callback(); } finally { release(); if (this.#tails.get(key) === current) this.#tails.delete(key); }
  }
  hold() {
    const held = gate();
    void this.runExclusive('auth-origin-test-holder', () => held.promise);
    return held.open;
  }
  async close() {}
}

function integrityClient(api, realtime = {}, locks = undefined) {
  return createPlayerClient({
    baseUrl: 'https://api.example.test', environmentId: env, fetch: api.fetch,
    ...(locks === undefined ? {} : { browser: { ...createBrowserAdapter({ journal: 'memory', navigator: {}, BroadcastChannel: null }), locks } }),
    realtime: { webSocket: (url, protocols) => new FakeWebSocket(url, protocols), autoReconnect: false, heartbeatMs: 60_000, ...realtime },
  });
}

async function finishRealtimeAuth(client, connecting) {
  await until(() => FakeWebSocket.instances.length > 0, 'ticket must open a socket');
  const socket = FakeWebSocket.instances.at(-1);
  socket.open();
  assert.deepEqual(socket.sent[0], { type: 'Authenticate', protocolVersion: 1, ticket: 'one-use-ticket' });
  socket.receive({ type: 'Ready', protocolVersion: 1, connectionId: connection, playerId: player, sessionEpoch: '7', authorityGeneration: '3' });
  await connecting;
  assert.equal(client.realtime.state.status, 'ready');
  return socket;
}

test('a ticket requested while a command holds the CSRF lane waits and then sends the rotated token', async () => {
  FakeWebSocket.instances.length = 0;
  const api = strictCsrfApi();
  const client = integrityClient(api);
  await client.session.restore();
  const commandGate = gate();
  api.gates.command.push(commandGate);
  const commands = client.plugin(commandBinding()).commands;
  const sending = (await commands.complete.prepare({ x: 1 })).send();
  await until(() => api.calls.length === 1, 'command must reach the server');
  const connecting = client.realtime.connect();
  for (let index = 0; index < 10; index++) await tick();
  assert.deepEqual(api.calls, [{ kind: 'command', token: 'csrf-1' }], 'ticket must not share the in-flight command token');
  commandGate.open();
  await sending;
  await finishRealtimeAuth(client, connecting);
  assert.deepEqual(api.calls, [{ kind: 'command', token: 'csrf-1' }, { kind: 'ticket', token: 'csrf-2' }]);
  assert.deepEqual(api.forbidden, []);
  assert.equal(api.csrfCalls, 0);
  assert.equal(client.session.state.status, 'authenticated');
  await client.dispose();
});

test('a command queued behind an in-flight ticket uses the ticket response token adopted before the lane is released', async () => {
  FakeWebSocket.instances.length = 0;
  const api = strictCsrfApi();
  const client = integrityClient(api);
  await client.session.restore();
  const ticketGate = gate();
  api.gates.ticket.push(ticketGate);
  const connecting = client.realtime.connect();
  await until(() => api.calls.length === 1, 'ticket must reach the server');
  const commands = client.plugin(commandBinding()).commands;
  const sending = (await commands.complete.prepare({ x: 1 })).send();
  for (let index = 0; index < 10; index++) await tick();
  assert.deepEqual(api.calls, [{ kind: 'ticket', token: 'csrf-1' }], 'command must wait for the ticket lane');
  ticketGate.open();
  await sending;
  assert.deepEqual(api.calls, [{ kind: 'ticket', token: 'csrf-1' }, { kind: 'command', token: 'csrf-2' }]);
  assert.deepEqual(api.forbidden, []);
  assert.equal(api.csrfCalls, 0);
  await finishRealtimeAuth(client, connecting);
  await client.dispose();
});

test('a ticket 403 refreshes the CSRF grant once, retries once and keeps the player session authenticated', async () => {
  FakeWebSocket.instances.length = 0;
  const api = strictCsrfApi({ sessionToken: 'csrf-stale', cookie: null });
  const states = [];
  const client = integrityClient(api);
  await client.session.restore();
  client.session.subscribe((state) => states.push(state.status));
  const connecting = client.realtime.connect();
  await finishRealtimeAuth(client, connecting);
  assert.deepEqual(api.calls, [{ kind: 'ticket', token: 'csrf-stale' }, { kind: 'ticket', token: 'csrf-2' }]);
  assert.equal(api.csrfCalls, 1);
  assert.equal(client.session.state.status, 'authenticated');
  assert.deepEqual(states, []);
  // The retried ticket's rotated token is the client's next token: the next command is accepted first time.
  const commands = client.plugin(commandBinding()).commands;
  await (await commands.complete.prepare({ x: 1 })).send();
  assert.deepEqual(api.calls.at(-1), { kind: 'command', token: 'csrf-3' });
  assert.deepEqual(api.forbidden, [{ kind: 'ticket', token: 'csrf-stale' }]);
  await client.dispose();
});

test('a second ticket 403 after the single CSRF refresh is a real auth rejection and requires reauth', async () => {
  FakeWebSocket.instances.length = 0;
  const api = strictCsrfApi({ ticketStatuses: [403, 403] });
  const client = integrityClient(api);
  await client.session.restore();
  await assert.rejects(client.realtime.connect(), (error) => error instanceof CrxError && error.kind === ErrorKind.Auth && error.status === 403);
  assert.equal(api.calls.filter(({ kind }) => kind === 'ticket').length, 2);
  assert.equal(api.csrfCalls, 1);
  assert.equal(FakeWebSocket.instances.length, 0);
  assert.equal(client.realtime.state.status, 'reauthRequired');
  assert.equal(client.session.state.status, 'reauthRequired');
  await client.dispose();
});

test('a ticket 401 is never retried and requires reauth without a CSRF refresh', async () => {
  FakeWebSocket.instances.length = 0;
  const api = strictCsrfApi({ ticketStatuses: [401] });
  const client = integrityClient(api);
  await client.session.restore();
  await assert.rejects(client.realtime.connect(), (error) => error instanceof CrxError && error.kind === ErrorKind.Auth && error.status === 401);
  assert.deepEqual(api.calls, [{ kind: 'ticket', token: 'csrf-1' }]);
  assert.equal(api.csrfCalls, 0);
  assert.equal(client.realtime.state.status, 'reauthRequired');
  assert.equal(client.session.state.status, 'reauthRequired');
  await client.dispose();
});

test('the ticket deadline bounds the wait for the CSRF lane and a timed-out ticket is never sent later', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const api = strictCsrfApi();
  const client = integrityClient(api, { clock, authTimeoutMs: 25 });
  await client.session.restore();
  const commandGate = gate();
  api.gates.command.push(commandGate);
  const commands = client.plugin(commandBinding()).commands;
  const sending = (await commands.complete.prepare({ x: 1 })).send();
  await until(() => api.calls.length === 1, 'command must reach the server');
  const connecting = client.realtime.connect();
  await tick();
  clock.advance(25);
  await assert.rejects(connecting, (error) => error instanceof CrxError && error.kind === ErrorKind.Timeout);
  assert.equal(client.session.state.status, 'authenticated');
  commandGate.open();
  await sending;
  for (let index = 0; index < 10; index++) await tick();
  assert.deepEqual(api.calls, [{ kind: 'command', token: 'csrf-1' }], 'a timed-out ticket must not reach the server');
  assert.equal(api.cookie, 'csrf-2', 'the command rotation stays unconsumed for the next request');
  await client.dispose();
});

for (const order of ['ticket-first', 'command-first']) {
  test(`with one CSRF cookie shared by two clients, each 403 recovery grants and retries in one lane section (${order})`, async () => {
    FakeWebSocket.instances.length = 0;
    const api = strictCsrfApi({ sessionToken: 'csrf-stale', cookie: null });
    const lock = new FifoLock();
    const ticketClient = integrityClient(api, {}, lock);
    const commandClient = integrityClient(api, {}, lock);
    await ticketClient.session.restore();
    await commandClient.session.restore();
    const prepared = await commandClient.plugin(commandBinding()).commands.complete.prepare({ x: 1 });
    const firstGate = gate();
    api.gates[order === 'ticket-first' ? 'ticket' : 'command'].push(firstGate);
    let connecting;
    let sending;
    if (order === 'ticket-first') {
      connecting = ticketClient.realtime.connect();
      await until(() => api.calls.length === 1, 'the ticket reaches the server');
      sending = prepared.send();
    } else {
      sending = prepared.send();
      await until(() => api.calls.length === 1, 'the command reaches the server');
      connecting = ticketClient.realtime.connect();
    }
    let settled = false;
    const connected = connecting.then(() => null, (error) => error).finally(() => { settled = true; });
    const sent = sending.then(() => null, (error) => error);
    for (let index = 0; index < 10; index++) await tick();
    // Both first attempts carry the stale token; the second one is queued in the shared lane.
    firstGate.open();
    assert.equal(await sent, null, 'the command survives the other client\'s recovery');
    await until(() => FakeWebSocket.instances.length > 0 || settled, 'ticket recovery');
    if (FakeWebSocket.instances.length > 0) await finishRealtimeAuth(ticketClient, connecting);
    assert.equal(await connected, null, 'the ticket survives the other client\'s recovery');
    assert.equal(ticketClient.session.state.status, 'authenticated');
    assert.equal(commandClient.session.state.status, 'authenticated');
    assert.deepEqual(api.forbidden.map(({ kind, token }) => [kind, token]), order === 'ticket-first'
      ? [['ticket', 'csrf-stale'], ['command', 'csrf-stale']]
      : [['command', 'csrf-stale'], ['ticket', 'csrf-stale']]);
    assert.equal(api.csrfCalls, 2);
    await ticketClient.dispose();
    await commandClient.dispose();
  });
}

test('a ticket whose deadline passes while it waits for the lane sends neither a CSRF grant nor the ticket', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const api = strictCsrfApi({ sessionToken: null, cookie: null });
  const lock = new FifoLock();
  const client = integrityClient(api, { clock, authTimeoutMs: 25 }, lock);
  await client.session.restore();
  const release = lock.hold();
  const connecting = client.realtime.connect();
  await tick();
  clock.advance(25);
  await assert.rejects(connecting, (error) => error instanceof CrxError && error.kind === ErrorKind.Timeout);
  release();
  for (let index = 0; index < 10; index++) await tick();
  assert.equal(api.csrfCalls, 0, 'no CSRF grant after the deadline');
  assert.deepEqual(api.calls, []);
  assert.equal(client.session.state.status, 'authenticated');
  await client.dispose();
});

test('a logout while the ticket waits for the lane sends no ticket request', async () => {
  FakeWebSocket.instances.length = 0;
  const api = strictCsrfApi();
  const lock = new FifoLock();
  const client = integrityClient(api, {}, lock);
  await client.session.restore();
  const release = lock.hold();
  const outcome = client.realtime.connect().then(() => null, (error) => error);
  await tick();
  const loggingOut = client.session.logout();
  release();
  assert.equal((await loggingOut).status, 'signedOut');
  const error = await outcome;
  assert.ok(error instanceof CrxError && error.kind === ErrorKind.ScopeChanged, String(error));
  assert.deepEqual(api.calls.map(({ kind }) => kind), ['logout']);
  assert.equal(api.csrfCalls, 0);
  assert.equal(FakeWebSocket.instances.length, 0);
  await client.dispose();
});

test('a dispose while the ticket waits for the lane sends no request', async () => {
  FakeWebSocket.instances.length = 0;
  const api = strictCsrfApi({ sessionToken: null, cookie: null });
  const lock = new FifoLock();
  const client = integrityClient(api, {}, lock);
  await client.session.restore();
  const release = lock.hold();
  const outcome = client.realtime.connect().then(() => null, (error) => error);
  await tick();
  await client.dispose();
  release();
  for (let index = 0; index < 10; index++) await tick();
  assert.ok((await outcome) instanceof CrxError);
  assert.deepEqual(api.calls, []);
  assert.equal(api.csrfCalls, 0);
});

test('a logout during the in-lane CSRF grant stops the ticket before it is sent', async () => {
  FakeWebSocket.instances.length = 0;
  const api = strictCsrfApi({ sessionToken: null, cookie: null });
  const client = integrityClient(api);
  await client.session.restore();
  const grant = gate();
  api.gates.csrf.push(grant);
  const outcome = client.realtime.connect().then(() => null, (error) => error);
  await until(() => api.csrfCalls === 1, 'the grant is in flight');
  const loggingOut = client.session.logout();
  grant.open();
  assert.equal((await loggingOut).status, 'signedOut');
  const error = await outcome;
  assert.ok(error instanceof CrxError && error.kind === ErrorKind.ScopeChanged, String(error));
  assert.deepEqual(api.calls.map(({ kind }) => kind), ['logout']);
  await client.dispose();
});

test('a standalone RealtimeClient without csrfExchange keeps getCsrfToken/onCsrfToken and does not retry a 403', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const sent = [];
  const rotated = [];
  let authFailures = 0;
  let status = 200;
  const fetch = async (_url, options) => {
    sent.push(options.headers.get('x-csrf-token'));
    return status === 200 ? jsonResponse({ ticket: 'one-use-ticket' }, 200, { 'x-csrf-token': 'csrf-next' }) : jsonResponse({ code: 'csrf_rejected' }, status);
  };
  const realtime = new RealtimeClient(realtimeOptions(current, fetch, {
    autoReconnect: false,
    getCsrfToken: async () => 'csrf-standalone',
    onCsrfToken: (token) => rotated.push(token),
    onAuthFailure: () => { authFailures++; },
  }));
  await openRealtime(realtime);
  assert.deepEqual(sent, ['csrf-standalone']);
  assert.deepEqual(rotated, ['csrf-next']);
  realtime.dispose();

  status = 403;
  sent.length = 0;
  const rejecting = new RealtimeClient(realtimeOptions(current, fetch, {
    autoReconnect: false,
    getCsrfToken: async () => 'csrf-standalone',
    onAuthFailure: () => { authFailures++; },
  }));
  await assert.rejects(rejecting.connect(), (error) => error instanceof CrxError && error.kind === ErrorKind.Auth && error.status === 403);
  assert.deepEqual(sent, ['csrf-standalone']);
  assert.equal(authFailures, 1);
  assert.equal(rejecting.state.status, 'reauthRequired');
  rejecting.dispose();
});

test('a standalone RealtimeClient with refreshCsrfToken keeps its single SPEC-0362 ticket retry', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const sent = [];
  let refreshes = 0;
  const fetch = async (_url, options) => {
    const token = options.headers.get('x-csrf-token');
    sent.push(token);
    return token === 'csrf-fresh' ? jsonResponse({ ticket: 'one-use-ticket' }) : jsonResponse({ code: 'csrf_rejected' }, 403);
  };
  const realtime = new RealtimeClient(realtimeOptions(current, fetch, {
    autoReconnect: false,
    getCsrfToken: async () => 'csrf-stale',
    refreshCsrfToken: async () => { refreshes++; return 'csrf-fresh'; },
  }));
  await openRealtime(realtime);
  assert.deepEqual(sent, ['csrf-stale', 'csrf-fresh']);
  assert.equal(refreshes, 1);
  realtime.dispose();
});

// SPEC-0370 (Open Play SPEC-0147 D3): the session read carries the caller's own display name and email.

function profileApi(responses) {
  const queue = [...responses];
  const api = { csrfCalls: 0 };
  api.fetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/v1/auth/csrf') { api.csrfCalls++; return jsonResponse({ token: 'csrf' }, 200, { 'x-csrf-token': 'csrf' }); }
    if (path === '/v1/auth/session') {
      const next = queue.length > 1 ? queue.shift() : queue[0];
      return jsonResponse({ environmentId: env, playerId: player, sessionId: session, isGuest: false, activeOrganizationId: null, ...next });
    }
    if (['/v1/auth/sign-in/email', '/v1/auth/sign-up/email', '/v1/auth/sign-in/guest', '/v1/auth/guest/upgrade/email', '/v1/auth/refresh'].includes(path)) {
      return jsonResponse(null, 204, { 'x-csrf-token': 'csrf' });
    }
    if (path === '/v1/auth/logout') return jsonResponse(null, 204);
    throw new Error(`unexpected path: ${path}`);
  };
  return api;
}

test('restore, sign-in, sign-up, guest sign-in and guest upgrade expose the session displayName and email and notify listeners', async () => {
  const api = profileApi([
    { displayName: 'Ayşe Yılmaz', email: 'ayse@example.test' },
    { displayName: 'Ayşe Y.', email: 'ayse@example.test' },
    { isGuest: true, displayName: 'Guest-1a2b', email: null },
    { isGuest: false, displayName: 'Guest Upgraded', email: 'upgraded@example.test' },
  ]);
  const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch: api.fetch });
  const seen = [];
  client.session.subscribe((state) => { if (state.status === 'authenticated') seen.push([state.displayName, state.email]); });
  const restored = await client.session.restore();
  assert.equal(restored.displayName, 'Ayşe Yılmaz');
  assert.equal(restored.email, 'ayse@example.test');
  const refreshed = await client.session.refresh();
  assert.equal(refreshed.displayName, 'Ayşe Y.');
  assert.equal(client.session.state.displayName, 'Ayşe Y.');
  const guest = await client.session.signInGuest();
  assert.equal(guest.isGuest, true);
  assert.equal(guest.displayName, 'Guest-1a2b');
  assert.equal(guest.email, null);
  assert.ok('email' in guest);
  const upgraded = await client.session.upgradeGuest({ email: 'upgraded@example.test', password: 'not-for-logs', displayName: 'Guest Upgraded' });
  assert.equal(upgraded.isGuest, false);
  assert.equal(upgraded.displayName, 'Guest Upgraded');
  assert.equal(upgraded.email, 'upgraded@example.test');
  assert.deepEqual(seen, [
    ['Ayşe Yılmaz', 'ayse@example.test'],
    ['Ayşe Y.', 'ayse@example.test'],
    ['Guest-1a2b', null],
    ['Guest Upgraded', 'upgraded@example.test'],
  ]);
  await client.dispose();
});

test('refresh keeps the last displayName and email of the same player when the session read omits or garbles them', async () => {
  const other = '00000000-0000-0000-0000-0000000000ff';
  const api = profileApi([
    { displayName: 'Ayşe', email: 'ayse@example.test' },
    {},
    { displayName: '', email: 42 },
    { displayName: 'Ayşe Renamed', email: null },
    { playerId: other },
  ]);
  const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch: api.fetch });
  await client.session.restore();
  const omitted = await client.session.refresh();
  assert.equal(omitted.status, 'authenticated');
  assert.equal(omitted.displayName, 'Ayşe');
  assert.equal(omitted.email, 'ayse@example.test');
  const garbled = await client.session.refresh();
  assert.equal(garbled.displayName, 'Ayşe');
  assert.equal(garbled.email, 'ayse@example.test');
  const renamed = await client.session.refresh();
  assert.equal(renamed.displayName, 'Ayşe Renamed');
  assert.equal(renamed.email, null);
  const switched = await client.session.refresh();
  assert.equal(switched.playerId, other);
  assert.ok(!('displayName' in switched), 'another player must not inherit the previous display name');
  assert.ok(!('email' in switched), 'another player must not inherit the previous email');
  await client.dispose();
});

test('malformed session displayName/email values are ignored without discarding the session', async () => {
  const malformed = [
    { displayName: '', email: '' },
    { displayName: 'x'.repeat(257), email: `${'x'.repeat(320)}@e` },
    { displayName: 'a\u0000b', email: 'a\nb@example.test' },
    { displayName: 42, email: { address: 'ayse@example.test' } },
    { displayName: null, email: ['ayse@example.test'] },
  ];
  for (const fields of malformed) {
    const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch: profileApi([fields]).fetch });
    const state = await client.session.restore();
    assert.equal(state.status, 'authenticated', JSON.stringify(fields));
    assert.equal(state.playerId, player);
    assert.ok(!('displayName' in state), `displayName must be absent for ${JSON.stringify(fields)}`);
    assert.ok(!('email' in state), `email must be absent for ${JSON.stringify(fields)}`);
    await client.dispose();
  }
  const bounds = createPlayerClient({
    baseUrl: 'https://api.example.test', environmentId: env,
    fetch: profileApi([{ displayName: 'x'.repeat(256), email: `${'x'.repeat(318)}@e` }]).fetch,
  });
  const state = await bounds.session.restore();
  assert.equal(state.displayName, 'x'.repeat(256));
  assert.equal(state.email, `${'x'.repeat(318)}@e`);
  await bounds.dispose();
});

test('logout forgets the profile so a later session of the same player does not resurrect it', async () => {
  const api = profileApi([{ displayName: 'Ayşe', email: 'ayse@example.test' }, {}]);
  const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: env, fetch: api.fetch });
  await client.session.restore();
  await client.session.logout();
  assert.equal(client.session.state.status, 'signedOut');
  const again = await client.session.restore();
  assert.equal(again.playerId, player);
  assert.ok(!('displayName' in again));
  assert.ok(!('email' in again));
  await client.dispose();
});

/* SPEC-0373: yeniden bağlanma merdiveni seçeneği ve son soket kapanışının güvenli özeti */
test('reconnectBaseMs shortens the first retry and keeps the ×2 ladder; default stays 1000 ms', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), clock, random: () => 0, maxReconnectAttempts: 3, reconnectBaseMs: 250 });
  const socket = await openRealtime(realtime);
  const count = FakeWebSocket.instances.length;
  socket.close(1006, 'network lost');
  assert.equal(realtime.state.status, 'backoff');
  assert.equal(realtime.state.attempt, 1);
  clock.advance(249); await tick(); await tick();
  assert.equal(FakeWebSocket.instances.length, count, 'no retry before 250 ms');
  clock.advance(1); await tick(); await tick();
  assert.equal(FakeWebSocket.instances.length, count + 1, 'first retry at 250 ms');
  FakeWebSocket.instances.at(-1).close(1006, 'still down');     // 2. deneme: 500 ms
  assert.equal(realtime.state.attempt, 2);
  clock.advance(499); await tick(); await tick();
  assert.equal(FakeWebSocket.instances.length, count + 1, 'second retry waits 500 ms');
  clock.advance(1); await tick(); await tick();
  assert.equal(FakeWebSocket.instances.length, count + 2);
  await realtime.close();
  assert.throws(() => new RealtimeClient({ ...realtimeOptions(current, fetch), reconnectBaseMs: 50 }), (error) => error instanceof CrxError && error.kind === ErrorKind.Configuration);
  assert.throws(() => new RealtimeClient({ ...realtimeOptions(current, fetch), reconnectBaseMs: 10_001 }), (error) => error instanceof CrxError && error.kind === ErrorKind.Configuration);
});

test('lastClose carries the remote close code and a bounded, control-free reason; null before any close', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), clock, random: () => 0, maxReconnectAttempts: 2 });
  assert.equal(realtime.lastClose, null);
  const socket = await openRealtime(realtime);
  socket.close(1006, 'network lost');
  assert.deepEqual(realtime.lastClose, { code: 1006, reason: 'network lost', wasClean: null, local: false });
  clock.advance(1000); await tick(); await tick();
  const reconnected = FakeWebSocket.instances.at(-1);
  reconnected.close(4000, `x\u0001${'y'.repeat(300)}`);
  const second = realtime.lastClose;
  assert.equal(second.code, 4000);
  assert.equal(second.reason.length, 120);
  assert.ok(!second.reason.includes('\u0001'));
  assert.equal(second.local, false);
  await realtime.close();
});

// ── SPEC-0173 S2b: kapalı modül (`module_disabled`) SDK'da kaynak-durumu hatasıdır, terminal kimlik hatası DEĞİL ─────────

test('a correlated module-disabled realtime Error (InvalidPayload, retryable:false) is a resource-state error, never terminal Auth', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ ticket: 'one-use-ticket' });
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  const socket = await openRealtime(realtime);
  // Sunucu `plugins` kapalıyken bilet tüketiminde, 2 sn'lik yeniden kontrolde ve istemci çerçevesi başına kapıda `Error{InvalidPayload, retryable:false}` yazar (realtime.rs `app_error_code`, `module_open_or_close`).
  const joining = realtime.join(binding.modules.drive, { sceneId: scene });
  const moduleDisabled = socket.sent.at(-1);
  socket.receive({ type: 'Error', requestId: moduleDisabled.requestId, code: 'InvalidPayload', retryable: false });
  await assert.rejects(joining, (error) => error instanceof CrxError && error.kind === ErrorKind.Realtime && error.kind !== ErrorKind.Auth);
  assert.notEqual(realtime.state.status, 'reauthRequired', 'modül kapalıyken oturum yeniden kimlik istemez');

  // Karşıtlık: `PermissionDenied` (gerçek yetki hatası) terminal Auth'a çevrilir; ModuleDisabled bu koda eşlenseydi
  // abonelik kurtarması modül açılsa bile kalıcı biterdi (S1 incelemesi).
  const denied = realtime.join(binding.modules.drive, { sceneId: scene });
  const deniedFrame = socket.sent.at(-1);
  socket.receive({ type: 'Error', requestId: deniedFrame.requestId, code: 'PermissionDenied', retryable: false });
  await assert.rejects(denied, (error) => error instanceof CrxError && error.kind === ErrorKind.Auth);
  await realtime.close();
});

test('a connection-level module-disabled Error plus close keeps the realtime client in backoff and retries with a fresh ticket', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  let tickets = 0;
  const fetch = async () => { tickets++; return jsonResponse({ ticket: 'one-use-ticket' }); };
  const binding = createPluginBinding(artifact());
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), clock, random: () => 0, maxReconnectAttempts: 2 });
  const socket = await openRealtime(realtime);
  const joined = await joinRealtime(realtime, binding, socket);
  // Yeniden kontrolde (2 sn) kapanan açık soket: bağlantı düzeyi hata çerçevesi (requestId yok) ve ardından sunucu kapanışı.
  socket.receive({ type: 'Error', code: 'InvalidPayload', retryable: false });
  assert.notEqual(realtime.state.status, 'reauthRequired');
  assert.notEqual(realtime.state.status, 'upgradeRequired');
  socket.close(1000, 'module_disabled');
  assert.equal(realtime.state.status, 'backoff', 'terminal değil: modül sonradan açılırsa istemci yeniden bağlanır');
  assert.notEqual(joined.state, 'stale');
  clock.advance(1000);
  await tick();
  await tick();
  assert.equal(tickets, 2, 'yeniden bağlanma yeni bilet ister');
  await realtime.close();
});

test('a module-disabled Error during the Authenticate handshake rejects connect() as a resource error and a later connect() with a fresh ticket succeeds', async () => {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  let tickets = 0;
  const fetch = async () => { tickets++; return jsonResponse({ ticket: 'one-use-ticket' }); };
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), clock, random: () => 0, maxReconnectAttempts: 2 });
  // Bilet alındı, soket açıldı, `Authenticate` gitti; sunucu kapalı `plugins` yüzünden bilet tüketiminde
  // `Error{InvalidPayload, retryable:false}` (requestId yok) yazar ve kapatır: bağlantı HİÇ kurulmadı.
  const connecting = realtime.connect();
  await tick();
  const refused = FakeWebSocket.instances.at(-1);
  refused.open();
  assert.equal(refused.sent[0].type, 'Authenticate');
  refused.receive({ type: 'Error', code: 'InvalidPayload', retryable: false });
  refused.close(1000, '');
  await assert.rejects(connecting, (error) => error instanceof CrxError && error.kind !== ErrorKind.Auth);
  assert.notEqual(realtime.state.status, 'reauthRequired', 'modül kapalıyken el sıkışma kimlik reddi sayılmaz');
  assert.notEqual(realtime.state.status, 'upgradeRequired');
  assert.equal(realtime.state.status, 'backoff');
  // Hiç bağlanmamış istemci kendiliğinden yeniden denemez (`connectedOnce` yok): çağıran `connect()`'i yeniden çağırır.
  clock.advance(60_000);
  await tick();
  assert.equal(tickets, 1, 'hiç bağlanmamış istemci kendiliğinden yeniden bağlanmaz');
  // Modül açıldı: aynı istemciyle yeni `connect()` yeni bilet alır ve `Ready` ile biter.
  const reopened = await openRealtime(realtime);
  assert.equal(tickets, 2, 'yeni connect() yeni bilet ister');
  assert.ok(reopened);
  await realtime.close();
});

test('a ticket endpoint 404 module_disabled is a transport/resource error, not a reauth requirement', async () => {
  FakeWebSocket.instances.length = 0;
  const current = { value: { environmentId: env, playerId: player, generation: 1n } };
  const fetch = async () => jsonResponse({ code: 'module_disabled', message: 'module disabled: plugins', module: 'plugins' }, 404);
  const realtime = new RealtimeClient({ ...realtimeOptions(current, fetch), autoReconnect: false });
  await assert.rejects(realtime.connect(), (error) => error instanceof CrxError && error.kind !== ErrorKind.Auth && error.status === 404);
  assert.notEqual(realtime.state.status, 'reauthRequired', 'modül kapalıyken bilet 404 kimlik reddi sayılmaz');
  assert.equal(FakeWebSocket.instances.length, 0, 'bilet yokken soket açılmaz');
  await realtime.close();
});

// ── SPEC-0205 S6 (T6.9): sohbet susturma reddi (`PluginRejected` → `InvalidPayload` + `retryable:false`) SDK'da kimlik hatası değildir ─────────
// Sunucu susturulmuş göndericinin girdisini `Error{InvalidPayload, retryable:false}` ile reddeder (realtime.rs `app_error_code`). `PermissionDenied`
// olsaydı `errorForCode` terminal `Auth` üretir, `isTerminalRecoveryError` abonelik kurtarmasını kalıcı bitirirdi. Bu iki test bugünkü davranışı sabitler;
// sürüm ya da yayın değişmez (SDK yalnız test eklenir).

test('invalid_payload_error_frame_maps_to_realtime_kind_not_auth', async () => {
  const { realtime, socket, joined } = await liveDrive();
  const pending = joined.input.send({ x: 1 });
  const frame = inputFrames(socket).at(-1);
  socket.receive({ type: 'Error', requestId: frame.requestId, code: 'InvalidPayload', retryable: false });
  await assert.rejects(pending, (error) => error instanceof CrxError && error.kind === ErrorKind.Realtime && error.kind !== ErrorKind.Auth);
  assert.notEqual(realtime.state.status, 'reauthRequired', 'susturma reddi oturumu yeniden kimlik istemez');
  assert.notEqual(realtime.state.status, 'upgradeRequired');
  await realtime.close();
});

test('invalid_payload_is_not_terminal_for_recovery', async () => {
  const { realtime, socket, joined } = await liveDrive();
  const rejected = joined.input.send({ x: 1 });
  const rejectedFrame = inputFrames(socket).at(-1);
  socket.receive({ type: 'Error', requestId: rejectedFrame.requestId, code: 'InvalidPayload', retryable: false });
  await assert.rejects(rejected, (error) => error instanceof CrxError && error.kind === ErrorKind.Realtime);
  // `isTerminalRecoveryError` yalnız Auth/Contract/UpgradeRequired için doğrudur: abonelik canlı kalır, yeniden Join ve kimlik yenileme yoktur.
  assert.equal(joined.state, 'live', 'abonelik terminal kurtarma hatasıyla bitmez');
  assert.equal(joinCount(socket), 1, 'yeniden Join gönderilmez');
  assert.notEqual(realtime.state.status, 'reauthRequired');
  // Sonraki girdi aynı abonelikte gider ve onaylanır (susturma süresi dolduktan sonra mesajın kabulüne denk gelir).
  const next = await sendAndAck(socket, joined, 2);
  assert.equal(next.status, RealtimeAckStatus.Applied);
  assert.equal(joined.state, 'live');
  await realtime.close();
});
