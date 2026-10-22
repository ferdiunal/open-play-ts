import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { createPlayerClient, ACCOUNT_BANNED_CODE as playerBannedCode } from '../dist/player.js';
import { createBrowserAdapter } from '../dist/browser.js';
import { CrxError, ErrorKind, ACCOUNT_BANNED_CODE } from '../dist/error.js';
import * as root from '../dist/index.js';
import {
  GuestBootstrapVault,
  createMemoryGuestBootstrapStore,
  createStorageGuestBootstrapStore,
} from '../dist/guest-bootstrap.js';

const env = '00000000-0000-0000-0000-000000000001';
const env2 = '00000000-0000-0000-0000-0000000000e2';
const player = '00000000-0000-0000-0000-000000000002';
const session = '00000000-0000-0000-0000-000000000003';
const baseUrl = 'https://api.example.test';
const GUEST = '/v1/auth/sign-in/guest';
const EMAIL = '/v1/auth/sign-in/email';
const TOKEN = /^[0-9a-f]{64}$/;
const OLD_TOKEN = 'ab'.repeat(32);
const scope = { origin: baseUrl, environmentId: env };

const tick = () => new Promise((resolve) => setImmediate(resolve));
const bigintSafe = (_key, value) => typeof value === 'bigint' ? value.toString() : value;

function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
}
function plain(text, status, headers = {}) {
  return new Response(text, { status, headers: { 'content-type': 'text/plain', ...headers } });
}

/**
 * Open Play auth katmanını taklit eden sahte sunucu: CSRF kapısı (çift gönderim + her kabulde rotasyon)
 * uç işleyicisinden önce çalışır. Kapı reddi düz metin 403'tür ve döndürülmüş token taşımaz; uç işleyicisinin
 * hatası (kapı geçildikten sonra) döndürülmüş token'ı taşır — gerçek `csrf_guard` ile aynı.
 */
function createServer({ environmentId = env, routes = {}, timeline = [] } = {}) {
  const requests = [];
  const state = { sessionAlive: true, isGuest: true, csrf: undefined, seq: 0 };
  const defaults = {
    [GUEST]: () => ({ status: 200, body: { player: { id: player, is_guest: true } } }),
    [EMAIL]: () => ({ status: 200, body: { player: { id: player } } }),
    '/v1/auth/sign-up/email': () => ({ status: 200, body: { player: { id: player } } }),
    '/v1/auth/refresh': () => ({ status: 200, body: {} }),
    '/v1/auth/logout': () => ({ status: 204 }),
    '/v1/auth/session': () => state.sessionAlive
      ? { status: 200, body: { environment_id: environmentId, player_id: player, session_id: session, is_guest: state.isGuest } }
      : { status: 401, text: 'unauthenticated' },
  };
  async function fetch(url, init) {
    const path = new URL(url).pathname;
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ path, method, body, csrf: init.headers.get('x-csrf-token') });
    timeline.push(`http:${method} ${path}`);
    if (path === '/v1/auth/csrf') {
      state.csrf = `csrf-${++state.seq}`;
      return json({ token: state.csrf }, 200, { 'x-csrf-token': state.csrf });
    }
    let rotated = {};
    if (method !== 'GET') {
      if (init.headers.get('x-csrf-token') !== state.csrf) return plain('permission denied', 403);
      state.csrf = `csrf-${++state.seq}`;
      rotated = { 'x-csrf-token': state.csrf };
    }
    const handler = routes[path] ?? defaults[path];
    const outcome = await handler({ path, body, count: requests.filter((entry) => entry.path === path).length });
    if (outcome.status === 204) return new Response(null, { status: 204, headers: rotated });
    if (outcome.text !== undefined) return plain(outcome.text, outcome.status, rotated);
    return json(outcome.body, outcome.status, rotated);
  }
  return {
    fetch,
    requests,
    state,
    timeline,
    to: (path) => requests.filter((entry) => entry.path === path),
    /** Başka bir sekme CSRF çerezini döndürmüş gibi sunucudaki token'ı değiştirir. */
    rotateCsrfElsewhere: () => { state.csrf = `other-tab-${++state.seq}`; },
  };
}

function spyStore(timeline, inner = createMemoryGuestBootstrapStore()) {
  return {
    inner,
    get: (given) => { timeline.push('store:get'); return inner.get(given); },
    set: (given, token) => { timeline.push('store:set'); return inner.set(given, token); },
    clear: (given) => { timeline.push('store:clear'); return inner.clear(given); },
  };
}

function makeClient(server, extra = {}) {
  return createPlayerClient({ baseUrl, environmentId: env, fetch: server.fetch, ...extra });
}

/**
 * `localStorage`'ı geçici olarak tanımlar; Node 22'de global yoktur, test sonunda silinir. Tarayıcı bağlamını
 * `window` ile de taklit eder (SDK ortam deposunu yalnız pencere bağlamında kullanır); `{ window: false }`
 * süreç genelinde paylaşılan bir sunucu `localStorage`'ını (Node `--localstorage-file`) taklit eder.
 */
async function withLocalStorage(descriptor, body, { window = true } = {}) {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, ...descriptor });
  if (window) Object.defineProperty(globalThis, 'window', { configurable: true, value: globalThis });
  try { return await body(); } finally { delete globalThis.localStorage; delete globalThis.window; }
}

function fakeStorage() {
  const map = new Map();
  const calls = { get: 0, set: 0, remove: 0 };
  return {
    map,
    calls,
    getItem: (key) => { calls.get += 1; return map.get(key) ?? null; },
    setItem: (key, value) => { calls.set += 1; map.set(key, value); },
    removeItem: (key) => { calls.remove += 1; map.delete(key); },
  };
}

test('the first signInGuest writes the bootstrap token to the store before the request and sends exactly that token', async () => {
  const timeline = [];
  const server = createServer({ timeline });
  const store = spyStore(timeline);
  const client = makeClient(server, { guestBootstrap: store });

  const guest = await client.session.signInGuest();

  assert.equal(guest.status, 'authenticated');
  assert.equal(server.to(GUEST).length, 1);
  const sent = server.to(GUEST)[0].body.bootstrap_token;
  assert.match(sent, TOKEN);
  assert.equal(await store.inner.get(scope), sent);
  assert.ok(timeline.indexOf('store:set') !== -1 && timeline.indexOf('store:set') < timeline.indexOf(`http:POST ${GUEST}`), 'token must be persisted before the request leaves');
  await client.dispose();
});

test('a second signInGuest after the session was lost replays the same token, also from a new client over the same store', async () => {
  const server = createServer();
  const store = createMemoryGuestBootstrapStore();
  const client = makeClient(server, { guestBootstrap: store });
  await client.session.signInGuest();
  const first = server.to(GUEST)[0].body.bootstrap_token;

  server.state.sessionAlive = false;
  assert.equal((await client.session.restore()).status, 'signedOut');
  server.state.sessionAlive = true;
  await client.session.signInGuest();
  assert.equal(server.to(GUEST)[1].body.bootstrap_token, first);

  const reloaded = makeClient(server, { guestBootstrap: store });
  await reloaded.session.signInGuest();
  assert.equal(server.to(GUEST)[2].body.bootstrap_token, first);
  await client.dispose();
  await reloaded.dispose();
});

test('a stored token rejected by the endpoint (403) is deleted once and replaced by a new token in a single retry', async () => {
  const timeline = [];
  const server = createServer({
    timeline,
    routes: { [GUEST]: ({ body }) => body.bootstrap_token === OLD_TOKEN ? { status: 403, text: 'permission denied' } : { status: 200, body: { player: { id: player, is_guest: true } } } },
  });
  const store = spyStore(timeline);
  await store.inner.set(scope, OLD_TOKEN);
  const client = makeClient(server, { guestBootstrap: store });

  const guest = await client.session.signInGuest();

  assert.equal(guest.status, 'authenticated');
  const sent = server.to(GUEST).map((entry) => entry.body.bootstrap_token);
  assert.equal(sent.length, 2, 'one rejected attempt and exactly one retry');
  assert.equal(sent[0], OLD_TOKEN);
  assert.match(sent[1], TOKEN);
  assert.notEqual(sent[1], OLD_TOKEN);
  assert.equal(await store.inner.get(scope), sent[1]);
  assert.equal(timeline.filter((entry) => entry === 'store:clear').length, 1, 'the stale token is deleted exactly once');
  await client.dispose();
});

test('a 401 on guest sign-in never rotates the stored token: it goes to the caller as signedOut with one request', async () => {
  const timeline = [];
  const server = createServer({ timeline, routes: { [GUEST]: () => ({ status: 401, text: 'unauthenticated' }) } });
  const store = spyStore(timeline);
  await store.inner.set(scope, OLD_TOKEN);
  const client = makeClient(server, { guestBootstrap: store });

  await assert.rejects(client.session.signInGuest(), (error) => error instanceof CrxError && error.kind === ErrorKind.Auth && error.status === 401);

  assert.equal(server.to(GUEST).length, 1, 'a 401 is not a bootstrap rejection: no retry');
  assert.equal(await store.inner.get(scope), OLD_TOKEN, 'the stored capability must survive an unrelated 401');
  assert.equal(timeline.filter((entry) => entry === 'store:clear').length, 0);
  assert.equal(client.session.state.status, 'signedOut');
  await client.dispose();
});

test('a CSRF-layer 403 (no rotated token) never rotates the stored token, even after the single fresh-grant resend', async () => {
  const requests = [];
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    requests.push({ path, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
    if (path === '/v1/auth/csrf') return json({ token: 'csrf-x' }, 200, { 'x-csrf-token': 'csrf-x' });
    if (path === GUEST) return plain('permission denied', 403);
    throw new Error(`unexpected ${path}`);
  };
  const store = createMemoryGuestBootstrapStore();
  await store.set(scope, OLD_TOKEN);
  const client = createPlayerClient({ baseUrl, environmentId: env, fetch, guestBootstrap: store });

  await assert.rejects(client.session.signInGuest(), (error) => error instanceof CrxError && error.kind === ErrorKind.Auth && error.status === 403 && error.code === null);

  const guestRequests = requests.filter((entry) => entry.path === GUEST);
  assert.equal(guestRequests.length, 2, 'the request and its single CSRF resend, never a replacement token');
  assert.ok(guestRequests.every((entry) => entry.body.bootstrap_token === OLD_TOKEN), 'only the stored token is ever sent');
  assert.equal(await store.get(scope), OLD_TOKEN, 'a CSRF rejection must not delete a valid capability');
  await client.dispose();
});

test('a second rejection after the retry goes to the caller without a loop and leaves signedOut', async () => {
  const server = createServer({ routes: { [GUEST]: () => ({ status: 403, text: 'permission denied' }) } });
  const store = createMemoryGuestBootstrapStore();
  await store.set(scope, OLD_TOKEN);
  const client = makeClient(server, { guestBootstrap: store });

  await assert.rejects(client.session.signInGuest(), (error) => error instanceof CrxError && error.kind === ErrorKind.Auth && error.status === 403 && error.code === null);

  assert.equal(server.to(GUEST).length, 2, 'stored token once, replacement once, never a third request');
  assert.equal(client.session.state.status, 'signedOut');
  const kept = await store.get(scope);
  assert.match(kept, TOKEN);
  assert.notEqual(kept, OLD_TOKEN, 'the stale token must not survive');
  await client.dispose();
});

test('a token generated by this very call is not rotated when the server rejects it', async () => {
  const server = createServer({ routes: { [GUEST]: () => ({ status: 403, text: 'permission denied' }) } });
  const client = makeClient(server, { guestBootstrap: createMemoryGuestBootstrapStore() });

  await assert.rejects(client.session.signInGuest(), (error) => error instanceof CrxError && error.kind === ErrorKind.Auth);

  assert.equal(server.to(GUEST).length, 1);
  await client.dispose();
});

test('logout, e-mail sign-in, e-mail sign-up and restore(isGuest = false) clear the stored bootstrap', async () => {
  const cases = [
    ['logout', async (client) => { await client.session.signInGuest(); await client.session.logout(); }],
    ['signInEmail', (client) => client.session.signInEmail({ email: 'p@example.test', password: 'hunter2' })],
    ['signUpEmail', (client) => client.session.signUpEmail({ email: 'p@example.test', password: 'hunter2', displayName: 'P' })],
    ['restore', (client) => client.session.restore()],
    // a server that does not report is_guest: only the explicit post-credential clear can drop the capability
    ['signInEmail without is_guest', (client) => client.session.signInEmail({ email: 'p@example.test', password: 'hunter2' })],
  ];
  for (const [name, act] of cases) {
    const server = createServer(name.endsWith('without is_guest')
      ? { routes: { '/v1/auth/session': () => ({ status: 200, body: { environment_id: env, player_id: player, session_id: session } }) } }
      : {});
    server.state.isGuest = name === 'logout';
    const store = createMemoryGuestBootstrapStore();
    await store.set(scope, OLD_TOKEN);
    const client = makeClient(server, { guestBootstrap: store });

    await act(client);
    await tick();

    if (name === 'logout') assert.equal(server.to('/v1/auth/logout').length, 1);
    assert.equal(await store.get(scope), undefined, `${name} must clear the capability`);
    await client.dispose();
  }
});

test('restore keeps the bootstrap for a guest session and when the server does not say', async () => {
  for (const isGuest of [true, undefined]) {
    const server = createServer({
      routes: { '/v1/auth/session': () => ({ status: 200, body: { environment_id: env, player_id: player, session_id: session, ...(isGuest === undefined ? {} : { is_guest: isGuest }) } }) },
    });
    const store = createMemoryGuestBootstrapStore();
    await store.set(scope, OLD_TOKEN);
    const client = makeClient(server, { guestBootstrap: store });

    assert.equal((await client.session.restore()).status, 'authenticated');
    await tick();

    assert.equal(await store.get(scope), OLD_TOKEN, `is_guest ${String(isGuest)}`);
    await client.dispose();
  }
});

test('logout keeps the guest identity when the server answers 403 (ambiguous) and clears it on 401', async () => {
  for (const [status, cleared] of [[403, false], [401, true]]) {
    const server = createServer({ routes: { '/v1/auth/logout': () => ({ status, text: 'rejected' }) } });
    const store = createMemoryGuestBootstrapStore();
    const client = makeClient(server, { guestBootstrap: store });
    await client.session.signInGuest();
    const token = server.to(GUEST)[0].body.bootstrap_token;

    assert.equal((await client.session.logout()).status, 'signedOut');
    await tick();

    assert.equal(await store.get(scope), cleared ? undefined : token, `logout answered ${status}`);
    await client.dispose();
  }
});

test('without a store in Node, or with an unreachable localStorage, the token lives in memory for the client', async () => {
  const server = createServer();
  const client = makeClient(server);
  await client.session.signInGuest();
  server.state.sessionAlive = false;
  await client.session.restore();
  server.state.sessionAlive = true;
  await client.session.signInGuest();
  assert.equal(server.to(GUEST)[1].body.bootstrap_token, server.to(GUEST)[0].body.bootstrap_token);
  await client.dispose();

  await withLocalStorage({ get() { throw new Error('SecurityError'); } }, async () => {
    const blockedServer = createServer();
    const blocked = makeClient(blockedServer);
    await blocked.session.signInGuest();
    blockedServer.state.sessionAlive = false;
    await blocked.session.restore();
    blockedServer.state.sessionAlive = true;
    await blocked.session.signInGuest();
    assert.equal(blockedServer.to(GUEST)[1].body.bootstrap_token, blockedServer.to(GUEST)[0].body.bootstrap_token);
    await blocked.dispose();
  });
});

test('in a browser the default store is localStorage under a versioned origin + environment key and survives a new client', async () => {
  const storage = fakeStorage();
  await withLocalStorage({ value: storage, writable: true }, async () => {
    const server = createServer();
    const client = makeClient(server);
    await client.session.signInGuest();
    const sent = server.to(GUEST)[0].body.bootstrap_token;
    assert.equal(storage.map.get(`crx-guest-bootstrap:v1:${baseUrl}:${env}`), sent);
    await client.dispose();

    const reloaded = makeClient(server);
    await reloaded.session.signInGuest();
    assert.equal(server.to(GUEST)[1].body.bootstrap_token, sent);
    await reloaded.dispose();
  });
});

test('a throwing localStorage degrades to memory and never replays a stale token it failed to delete', async () => {
  const storage = {
    ...fakeStorage(),
    removeItem() { throw new Error('QuotaExceeded'); },
  };
  await withLocalStorage({ value: storage, writable: true }, async () => {
    const server = createServer();
    const client = makeClient(server);
    await client.session.signInGuest();
    const first = server.to(GUEST)[0].body.bootstrap_token;
    assert.equal(storage.map.size, 1);

    await client.session.logout();
    await tick();
    await client.session.signInGuest();

    const second = server.to(GUEST)[1].body.bootstrap_token;
    assert.match(second, TOKEN);
    assert.notEqual(second, first, 'the token that could not be deleted must not be replayed after logout');
    await client.dispose();
  });
});

test('a custom store that throws on every call never breaks sign-in and falls back to memory', async () => {
  const broken = {
    get() { throw new Error('read failed'); },
    set() { throw new Error('write failed'); },
    clear() { throw new Error('clear failed'); },
  };
  const server = createServer();
  const client = makeClient(server, { guestBootstrap: broken });
  await client.session.signInGuest();
  server.state.sessionAlive = false;
  await client.session.restore();
  server.state.sessionAlive = true;
  await client.session.signInGuest();
  const [first, second] = server.to(GUEST).map((entry) => entry.body.bootstrap_token);
  assert.match(first, TOKEN);
  assert.equal(second, first);

  await client.session.logout();
  await tick();
  await client.session.signInGuest();
  assert.notEqual(server.to(GUEST)[2].body.bootstrap_token, first);
  await client.dispose();
});

test('guestBootstrap false never stores: each call sends a fresh token and ambient storage is untouched', async () => {
  const storage = fakeStorage();
  await withLocalStorage({ value: storage, writable: true }, async () => {
    const server = createServer();
    const client = makeClient(server, { guestBootstrap: false });
    await client.session.signInGuest();
    server.state.sessionAlive = false;
    await client.session.restore();
    server.state.sessionAlive = true;
    await client.session.signInGuest();
    await client.session.logout();
    await tick();
    const [first, second] = server.to(GUEST).map((entry) => entry.body.bootstrap_token);
    assert.match(first, TOKEN);
    assert.match(second, TOKEN);
    assert.notEqual(first, second);
    assert.deepEqual(storage.calls, { get: 0, set: 0, remove: 0 });
    await client.dispose();
  });
});

test('the stored token is scoped by origin and environment', async () => {
  const store = createMemoryGuestBootstrapStore();
  const first = createServer();
  const second = createServer({ environmentId: env2 });
  const a = makeClient(first, { guestBootstrap: store });
  const b = createPlayerClient({ baseUrl, environmentId: env2, fetch: second.fetch, guestBootstrap: store });
  await a.session.signInGuest();
  await b.session.signInGuest();
  const tokenA = first.to(GUEST)[0].body.bootstrap_token;
  const tokenB = second.to(GUEST)[0].body.bootstrap_token;
  assert.notEqual(tokenA, tokenB);
  assert.equal(await store.get(scope), tokenA);
  assert.equal(await store.get({ origin: baseUrl, environmentId: env2 }), tokenB);
  assert.equal(await store.get({ origin: 'https://other.example.test', environmentId: env }), undefined);
  await a.dispose();
  await b.dispose();
});

test('a lost response keeps the persisted token so the next explicit call reaches the same guest', async () => {
  const server = createServer({
    routes: {
      [GUEST]: ({ count }) => {
        if (count === 1) throw new Error('connection reset');
        return { status: 200, body: { player: { id: player, is_guest: true } } };
      },
    },
  });
  const store = createMemoryGuestBootstrapStore();
  const client = makeClient(server, { guestBootstrap: store });
  server.state.sessionAlive = false;

  await assert.rejects(client.session.signInGuest(), (error) => error instanceof CrxError && error.kind === ErrorKind.UnknownOutcome);
  const lost = server.to(GUEST)[0].body.bootstrap_token;
  assert.equal(await store.get(scope), lost);

  server.state.sessionAlive = true;
  await client.session.signInGuest();
  assert.equal(server.to(GUEST)[1].body.bootstrap_token, lost);
  await client.dispose();
});

test('the raw bootstrap token never shows in state, errors, JSON or inspect output', async () => {
  const server = createServer({ routes: { [GUEST]: () => ({ status: 403, text: 'permission denied' }) } });
  const client = makeClient(server);
  let failure;
  try { await client.session.signInGuest(); } catch (error) { failure = error; }
  assert.ok(failure instanceof CrxError);
  const tokens = server.to(GUEST).map((entry) => entry.body.bootstrap_token);
  assert.equal(tokens.length, 1);

  const okServer = createServer();
  const okClient = makeClient(okServer);
  const state = await okClient.session.signInGuest();
  tokens.push(okServer.to(GUEST)[0].body.bootstrap_token);

  const surfaces = [
    JSON.stringify(failure), String(failure), failure.message, String(failure.stack), inspect(failure, { depth: 8, showHidden: true }),
    JSON.stringify(state, bigintSafe), inspect(state, { depth: 8, showHidden: true }),
    JSON.stringify(okClient.session.state, bigintSafe), inspect(okClient.session.state, { depth: 8, showHidden: true }),
    inspect(client, { depth: 8, showHidden: true }), inspect(okClient, { depth: 8, showHidden: true }),
    inspect(okClient.session, { depth: 8, showHidden: true }),
  ];
  for (const token of tokens) {
    assert.match(token, TOKEN);
    for (const surface of surfaces) assert.ok(!surface.includes(token), 'raw bootstrap token leaked');
  }
  await client.dispose();
  await okClient.dispose();
});

test('an invalid guestBootstrap option is a configuration error', () => {
  for (const guestBootstrap of [{}, true, 'store', { get() {}, set() {} }]) {
    assert.throws(
      () => createPlayerClient({ baseUrl, environmentId: env, fetch: async () => json({}), guestBootstrap }),
      (error) => error instanceof CrxError && error.kind === ErrorKind.Configuration,
    );
  }
});

test('account_banned on guest sign-in becomes the banned state with the typed error, one request and the bootstrap kept', async () => {
  const server = createServer({
    routes: { [GUEST]: () => ({ status: 403, body: { code: ACCOUNT_BANNED_CODE, message: 'account banned' } }) },
  });
  const store = createMemoryGuestBootstrapStore();
  const client = makeClient(server, { guestBootstrap: store });
  const seen = [];
  client.session.subscribe((state) => seen.push(state.status));
  await store.set(scope, OLD_TOKEN);

  await assert.rejects(client.session.signInGuest(), (error) => (
    error instanceof CrxError && error.kind === ErrorKind.Auth && error.status === 403 && error.code === 'account_banned'
  ));

  assert.equal(client.session.state.status, 'banned');
  assert.deepEqual(seen, ['authenticating', 'banned']);
  assert.equal(server.to(GUEST).length, 1, 'a banned answer is neither re-sent for CSRF nor retried with a new token');
  assert.equal(await store.get(scope), OLD_TOKEN, 'the banned player must not get a new guest');
  await client.dispose();
});

test('account_banned on e-mail sign-in and on refresh becomes banned and is never re-sent', async () => {
  const banned = () => ({ status: 403, body: { code: ACCOUNT_BANNED_CODE, message: 'account banned' } });
  const signIn = createServer({ routes: { [EMAIL]: banned } });
  const first = makeClient(signIn);
  await assert.rejects(first.session.signInEmail({ email: 'p@example.test', password: 'hunter2' }), (error) => error.code === 'account_banned' && error.status === 403);
  assert.equal(first.session.state.status, 'banned');
  assert.equal(signIn.to(EMAIL).length, 1);
  await first.dispose();

  const refresh = createServer({ routes: { '/v1/auth/refresh': banned } });
  const second = makeClient(refresh);
  await second.session.signInGuest();
  await assert.rejects(second.session.refresh(), (error) => error instanceof CrxError && error.code === 'account_banned' && error.kind === ErrorKind.Auth);
  assert.equal(second.session.state.status, 'banned');
  assert.equal(refresh.to('/v1/auth/refresh').length, 1);
  await second.dispose();
});

test('a plain-text 403 stays a signedOut regression and is not mistaken for a ban', async () => {
  const server = createServer({ routes: { [GUEST]: () => ({ status: 403, text: 'permission denied' }) } });
  const client = makeClient(server, { guestBootstrap: false });

  await assert.rejects(client.session.signInGuest(), (error) => error instanceof CrxError && error.kind === ErrorKind.Auth && error.status === 403 && error.code === null);

  assert.equal(client.session.state.status, 'signedOut');
  await client.dispose();
});

test('a wrong e-mail password (endpoint 403) is attempted once, not re-sent as a CSRF retry', async () => {
  const server = createServer({ routes: { [EMAIL]: () => ({ status: 403, text: 'permission denied' }) } });
  const client = makeClient(server);

  await assert.rejects(client.session.signInEmail({ email: 'p@example.test', password: 'wrong' }), (error) => error instanceof CrxError && error.status === 403);

  assert.equal(server.to(EMAIL).length, 1);
  assert.equal(client.session.state.status, 'signedOut');
  await client.dispose();
});

test('a real CSRF rejection on guest sign-in is re-sent exactly once with a fresh grant and keeps the token', async () => {
  const server = createServer();
  const store = createMemoryGuestBootstrapStore();
  const client = makeClient(server, { guestBootstrap: store });
  await client.session.signInGuest();
  const token = server.to(GUEST)[0].body.bootstrap_token;
  server.state.sessionAlive = false;
  await client.session.restore();
  server.state.sessionAlive = true;
  server.rotateCsrfElsewhere();

  await client.session.signInGuest();

  const attempts = server.to(GUEST);
  assert.equal(attempts.length, 3, 'first sign-in, the stale-CSRF attempt, and its single fresh-grant resend');
  assert.equal(attempts[1].body.bootstrap_token, token);
  assert.equal(attempts[2].body.bootstrap_token, token);
  assert.notEqual(attempts[1].csrf, attempts[2].csrf);
  assert.equal(server.to('/v1/auth/csrf').length, 2);
  assert.equal(await store.get(scope), token, 'a CSRF rejection must not delete a valid capability');
  await client.dispose();
});

test('a 403 that carries no rotated CSRF token counts as a CSRF rejection: re-sent once, then returned', async () => {
  let guestCalls = 0;
  const requests = [];
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    requests.push(path);
    if (path === '/v1/auth/csrf') return json({ token: 'csrf-x' }, 200, { 'x-csrf-token': 'csrf-x' });
    if (path === GUEST) { guestCalls += 1; return plain('permission denied', 403); }
    throw new Error(`unexpected ${path}`);
  };
  const store = createMemoryGuestBootstrapStore();
  const client = createPlayerClient({ baseUrl, environmentId: env, fetch, guestBootstrap: store });

  await assert.rejects(client.session.signInGuest(), (error) => error instanceof CrxError && error.status === 403);

  // fresh token: one request + one CSRF resend, no token rotation for a token this call generated
  assert.equal(guestCalls, 2);
  assert.equal(requests.filter((path) => path === '/v1/auth/csrf').length, 2);
  await client.dispose();
});

test('banned forgets the profile and ignores scopeInvalidated', async () => {
  const profile = { environment_id: env, player_id: player, session_id: session, is_guest: false, displayName: 'Ayla', email: 'ayla@example.test' };
  const bare = { environment_id: env, player_id: player, session_id: session, is_guest: false };
  const banned = () => ({ status: 403, body: { code: ACCOUNT_BANNED_CODE, message: 'account banned' } });
  let sessionBody = profile;
  let refreshOutcome = banned;
  const routes = {
    '/v1/auth/session': () => ({ status: 200, body: sessionBody }),
    '/v1/auth/refresh': () => refreshOutcome(),
  };
  const credentials = { email: 'ayla@example.test', password: 'hunter2' };

  // control: without a ban the same player keeps the last valid profile when the session omits it (SPEC-0147 D3)
  const control = makeClient(createServer({ routes }));
  assert.equal((await control.session.signInEmail(credentials)).displayName, 'Ayla');
  sessionBody = bare;
  const kept = await control.session.signInEmail(credentials);
  assert.equal(kept.displayName, 'Ayla');
  assert.equal(kept.email, 'ayla@example.test');
  await control.dispose();

  sessionBody = profile;
  const adapter = createBrowserAdapter({ journal: 'memory', navigator: {}, BroadcastChannel: null });
  const client = makeClient(createServer({ routes }), { browser: adapter });
  const authenticated = await client.session.signInEmail(credentials);
  assert.equal(authenticated.displayName, 'Ayla');
  await assert.rejects(client.session.refresh(), (error) => error.code === 'account_banned');
  assert.equal(client.session.state.status, 'banned');

  adapter.publish({ type: 'scopeInvalidated', generation: authenticated.generation });
  assert.equal(client.session.state.status, 'banned', 'a stale scope fence must not turn banned into reauthRequired');

  sessionBody = bare;
  const again = await client.session.signInEmail(credentials);
  assert.equal(again.displayName, undefined, 'a banned client forgets the profile');
  assert.equal(again.email, undefined);
  await client.dispose();

  // control for the fence: an authenticated client does react to the same event
  const otherAdapter = createBrowserAdapter({ journal: 'memory', navigator: {}, BroadcastChannel: null });
  const other = makeClient(createServer({ routes }), { browser: otherAdapter });
  const live = await other.session.signInEmail(credentials);
  otherAdapter.publish({ type: 'scopeInvalidated', generation: live.generation });
  assert.equal(other.session.state.status, 'reauthRequired');
  await other.dispose();
});

test('ACCOUNT_BANNED_CODE is the exported wire code', () => {
  assert.equal(ACCOUNT_BANNED_CODE, 'account_banned');
  assert.equal(root.ACCOUNT_BANNED_CODE, ACCOUNT_BANNED_CODE);
  assert.equal(playerBannedCode, ACCOUNT_BANNED_CODE);
  assert.equal(typeof root.createMemoryGuestBootstrapStore, 'function');
  assert.equal(typeof root.createStorageGuestBootstrapStore, 'function');
});

test('the vault ignores malformed stored values, orders async store calls and rotates atomically', async () => {
  const bag = new Map();
  const slow = (value) => new Promise((resolve) => setTimeout(() => resolve(value), 5));
  const asyncStore = {
    get: async (given) => slow(bag.get(given.environmentId)),
    set: async (given, token) => { await slow(); bag.set(given.environmentId, token); },
    clear: async (given) => { await slow(); bag.delete(given.environmentId); },
  };
  const vault = new GuestBootstrapVault(asyncStore, scope);

  bag.set(env, 'not-a-token');
  const generated = await vault.acquire();
  assert.equal(generated.stored, false);
  assert.match(generated.token, TOKEN);
  assert.equal(bag.get(env), generated.token);

  const replay = await vault.acquire();
  assert.deepEqual(replay, { token: generated.token, stored: true });

  void vault.clear();
  const afterClear = await vault.acquire();
  assert.equal(afterClear.stored, false, 'an acquire queued behind clear must not see the cleared token');
  assert.notEqual(afterClear.token, generated.token);

  const rotated = await vault.rotate(afterClear.token);
  assert.match(rotated, TOKEN);
  assert.notEqual(rotated, afterClear.token);
  assert.equal(bag.get(env), rotated);
});

test('createStorageGuestBootstrapStore writes under the versioned key and clears it', () => {
  const storage = fakeStorage();
  const store = createStorageGuestBootstrapStore(storage);
  store.set(scope, OLD_TOKEN);
  assert.equal(storage.map.get(`crx-guest-bootstrap:v1:${baseUrl}:${env}`), OLD_TOKEN);
  assert.equal(store.get(scope), OLD_TOKEN);
  store.clear(scope);
  assert.equal(store.get(scope), null);
});

// ---------------------------------------------------------------------------------------------------------------
// Review follow-ups (SPEC-0372): logout from banned, compare-and-swap rotation, hung stores, missing CSPRNG,
// environment id case, server-side localStorage. Identical in the Open Play repo copy.
// ---------------------------------------------------------------------------------------------------------------

test('logout from the banned state keeps the guest secret: the next signInGuest replays it and is banned again', async () => {
  for (const logoutStatus of [204, 401]) {
    const server = createServer({
      routes: {
        [GUEST]: () => ({ status: 403, body: { code: ACCOUNT_BANNED_CODE, message: 'account banned' } }),
        '/v1/auth/logout': () => logoutStatus === 204 ? { status: 204 } : { status: 401, text: 'unauthenticated' },
      },
    });
    const store = createMemoryGuestBootstrapStore();
    await store.set(scope, OLD_TOKEN);
    const client = makeClient(server, { guestBootstrap: store });

    await assert.rejects(client.session.signInGuest(), (error) => error.code === ACCOUNT_BANNED_CODE);
    assert.equal(client.session.state.status, 'banned');

    assert.equal((await client.session.logout()).status, 'signedOut');
    await tick();
    assert.equal(server.to('/v1/auth/logout').length, 1);
    assert.equal(await store.get(scope), OLD_TOKEN, `logout answered ${logoutStatus} must not drop the banned player's secret`);

    await assert.rejects(client.session.signInGuest(), (error) => error.code === ACCOUNT_BANNED_CODE);
    assert.deepEqual(server.to(GUEST).map((entry) => entry.body.bootstrap_token), [OLD_TOKEN, OLD_TOKEN], 'no new guest after logout');
    assert.equal(client.session.state.status, 'banned');
    await client.dispose();
  }
});

test('two clients over one store that are both rejected converge on a single replacement secret', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let rejected = 0;
  const handler = async ({ body }) => {
    if (body.bootstrap_token !== OLD_TOKEN) return { status: 200, body: { player: { id: player, is_guest: true } } };
    rejected += 1;
    if (rejected === 1) await gate;
    return { status: 403, text: 'permission denied' };
  };
  const slow = createServer({ routes: { [GUEST]: handler } });
  const fast = createServer({ routes: { [GUEST]: handler } });
  const store = createMemoryGuestBootstrapStore();
  await store.set(scope, OLD_TOKEN);
  const slowClient = makeClient(slow, { guestBootstrap: store });
  const fastClient = makeClient(fast, { guestBootstrap: store });

  const pending = slowClient.session.signInGuest();
  while (rejected < 1) await tick();
  await fastClient.session.signInGuest();
  const replacement = fast.to(GUEST)[1].body.bootstrap_token;
  assert.match(replacement, TOKEN);
  assert.notEqual(replacement, OLD_TOKEN);

  release();
  await pending;

  assert.deepEqual(slow.to(GUEST).map((entry) => entry.body.bootstrap_token), [OLD_TOKEN, replacement], 'the slower client adopts the secret the other tab already rotated to');
  assert.equal(await store.get(scope), replacement);
  await slowClient.dispose();
  await fastClient.dispose();
});

test('the vault rotates compare-and-swap: a different stored value is returned as is, the rejected one is replaced', async () => {
  const store = createMemoryGuestBootstrapStore();
  const vault = new GuestBootstrapVault(store, scope);
  await store.set(scope, OLD_TOKEN);

  const replaced = await vault.rotate(OLD_TOKEN);
  assert.match(replaced, TOKEN);
  assert.notEqual(replaced, OLD_TOKEN);
  assert.equal(await store.get(scope), replaced);

  assert.equal(await vault.rotate(OLD_TOKEN), replaced, 'a stale rejection must not discard a newer secret');
  assert.equal(await store.get(scope), replaced);

  await store.clear(scope);
  const fresh = await vault.rotate(OLD_TOKEN);
  assert.match(fresh, TOKEN);
  assert.equal(await store.get(scope), fresh, 'an emptied store is refilled');
});

test('a store that never answers falls back to memory after its own timeout and never blocks the vault', async () => {
  const calls = { get: 0, set: 0, clear: 0 };
  const hung = {
    get() { calls.get += 1; return new Promise(() => {}); },
    set() { calls.set += 1; return new Promise(() => {}); },
    clear() { calls.clear += 1; return new Promise(() => {}); },
  };
  const vault = new GuestBootstrapVault(hung, scope, 20);

  const started = Date.now();
  const first = await vault.acquire();
  assert.ok(Date.now() - started < 1_000, 'bounded by the store timeout, not by the store');
  assert.equal(first.stored, false);
  assert.match(first.token, TOKEN);
  assert.deepEqual(await vault.acquire(), { token: first.token, stored: true }, 'the token lives in memory now');
  await vault.clear();
  assert.equal((await vault.acquire()).stored, false);
  assert.deepEqual(calls, { get: 1, set: 0, clear: 0 }, 'a degraded vault stops calling the broken store');
});

test('a store that answers late is ignored, a store that answers in time keeps working', async () => {
  const bag = new Map();
  const delayed = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms));
  const slowStore = {
    get: (given) => delayed(80, bag.get(given.environmentId)),
    set: async (given, token) => { bag.set(given.environmentId, token); },
    clear: async (given) => { bag.delete(given.environmentId); },
  };
  const late = new GuestBootstrapVault(slowStore, scope, 20);
  bag.set(env, OLD_TOKEN);
  const first = await late.acquire();
  assert.notEqual(first.token, OLD_TOKEN, 'a read that missed its deadline is not trusted');
  assert.equal(first.stored, false);

  const prompt = new GuestBootstrapVault({ ...slowStore, get: async (given) => bag.get(given.environmentId) }, scope, 20);
  assert.deepEqual(await prompt.acquire(), { token: OLD_TOKEN, stored: true });
});

test('signInGuest obeys timeoutMs and the abort signal while a custom store hangs and leaves the state untouched', async () => {
  const hung = { get: () => new Promise(() => {}), set: () => new Promise(() => {}), clear: () => new Promise(() => {}) };

  const timedServer = createServer();
  const timed = makeClient(timedServer, { guestBootstrap: hung });
  const started = Date.now();
  await assert.rejects(timed.session.signInGuest({ timeoutMs: 80 }), (error) => error instanceof CrxError && error.kind === ErrorKind.Timeout);
  assert.ok(Date.now() - started < 2_000);
  assert.equal(timed.session.state.status, 'signedOut');
  assert.equal(timedServer.requests.length, 0, 'nothing reached the server');
  await timed.dispose();

  const abortedServer = createServer();
  const aborted = makeClient(abortedServer, { guestBootstrap: hung });
  const controller = new AbortController();
  const pending = aborted.session.signInGuest({ signal: controller.signal });
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(pending, (error) => error instanceof CrxError && error.kind === ErrorKind.Cancelled);
  assert.equal(aborted.session.state.status, 'signedOut');
  assert.equal(abortedServer.requests.length, 0);
  await aborted.dispose();
});

test('signInGuest still signs in after the default store timeout when a custom store never answers', async () => {
  const hung = { get: () => new Promise(() => {}), set: () => new Promise(() => {}), clear: () => new Promise(() => {}) };
  const server = createServer();
  const client = makeClient(server, { guestBootstrap: hung });

  const guest = await client.session.signInGuest();

  assert.equal(guest.status, 'authenticated');
  assert.match(server.to(GUEST)[0].body.bootstrap_token, TOKEN);
  server.state.sessionAlive = false;
  await client.session.restore();
  server.state.sessionAlive = true;
  await client.session.signInGuest();
  assert.equal(server.to(GUEST)[1].body.bootstrap_token, server.to(GUEST)[0].body.bootstrap_token, 'the memory fallback still replays');
  await client.dispose();
});

test('without a CSPRNG signInGuest throws a configuration error before touching the session state', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const server = createServer();
  const client = makeClient(server);
  await client.session.restore();
  const before = client.session.state;
  assert.equal(before.status, 'authenticated');
  const seen = [];
  client.session.subscribe((state) => seen.push(state.status));
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined });
  try {
    await assert.rejects(client.session.signInGuest(), (error) => error instanceof CrxError && error.kind === ErrorKind.Configuration);
  } finally {
    Object.defineProperty(globalThis, 'crypto', original);
  }
  assert.equal(client.session.state, before, 'the previous state object is kept, not moved to reauthRequired');
  assert.deepEqual(seen, [], 'no state change was published');
  assert.equal(server.to(GUEST).length, 0);
  await client.dispose();
});

test('the store key is scoped by the lower-case environment id', async () => {
  const upper = env2.toUpperCase();
  assert.notEqual(upper, env2);
  const store = createMemoryGuestBootstrapStore();
  const server = createServer({ environmentId: upper });
  const client = createPlayerClient({ baseUrl, environmentId: upper, fetch: server.fetch, guestBootstrap: store });
  await client.session.signInGuest();
  const sent = server.to(GUEST)[0].body.bootstrap_token;

  assert.equal(await store.get({ origin: baseUrl, environmentId: env2 }), sent);
  assert.equal(await store.get({ origin: baseUrl, environmentId: upper }), undefined);
  await client.dispose();

  const vaultStore = createMemoryGuestBootstrapStore();
  const generated = await new GuestBootstrapVault(vaultStore, { origin: baseUrl, environmentId: upper }).acquire();
  assert.equal(await vaultStore.get({ origin: baseUrl, environmentId: env2 }), generated.token);
});

test('a process-wide localStorage without a window context (server runtime) is never used', async () => {
  const storage = fakeStorage();
  await withLocalStorage({ value: storage, writable: true }, async () => {
    const server = createServer();
    const client = makeClient(server);
    await client.session.signInGuest();
    server.state.sessionAlive = false;
    await client.session.restore();
    server.state.sessionAlive = true;
    await client.session.signInGuest();
    await client.session.logout();
    await tick();

    assert.equal(server.to(GUEST)[1].body.bootstrap_token, server.to(GUEST)[0].body.bootstrap_token, 'memory still replays within the client');
    assert.deepEqual(storage.calls, { get: 0, set: 0, remove: 0 }, 'a shared server storage must not hold player secrets');
    assert.equal(storage.map.size, 0);
    await client.dispose();
  }, { window: false });
});

// ---------------------------------------------------------------------------------------------------------------
// open-play-ts only (SPEC-0372): the Open Play repo copy has no real `upgradeGuest`, so promotion, the shared
// identity-endpoint retry policy and the banned mapping on sign-up/upgrade are covered here.
// ---------------------------------------------------------------------------------------------------------------

const UPGRADE = '/v1/auth/guest/upgrade/email';
const SIGN_UP = '/v1/auth/sign-up/email';
const upgradeInput = { email: 'p@example.test', password: 'hunter2', displayName: 'Pilot' };

test('upgradeGuest clears the stored bootstrap once the server accepted the upgrade, even when the session omits is_guest', async () => {
  const server = createServer({
    routes: {
      [UPGRADE]: () => ({ status: 200, body: { player: { id: player } } }),
      '/v1/auth/session': () => ({ status: 200, body: { environment_id: env, player_id: player, session_id: session } }),
    },
  });
  const store = createMemoryGuestBootstrapStore();
  const client = makeClient(server, { guestBootstrap: store });
  await client.session.signInGuest();
  const token = server.to(GUEST)[0].body.bootstrap_token;
  assert.equal(await store.get(scope), token, 'guest sign-in must keep the capability while the session is a guest');

  assert.equal((await client.session.upgradeGuest(upgradeInput)).status, 'authenticated');
  await tick();

  assert.equal(server.to(UPGRADE).length, 1);
  assert.equal(await store.get(scope), undefined, 'a registered identity must not stay reachable through the guest capability');
  await client.dispose();
});

test('a rejected upgrade (endpoint 403) is attempted once and keeps the stored bootstrap', async () => {
  const server = createServer({ routes: { [UPGRADE]: () => ({ status: 403, text: 'permission denied' }) } });
  const store = createMemoryGuestBootstrapStore();
  const client = makeClient(server, { guestBootstrap: store });
  await client.session.signInGuest();
  const token = server.to(GUEST)[0].body.bootstrap_token;

  await assert.rejects(client.session.upgradeGuest(upgradeInput), (error) => error instanceof CrxError && error.kind === ErrorKind.Auth && error.status === 403);

  assert.equal(server.to(UPGRADE).length, 1, 'credentials must not be re-sent after an endpoint decision');
  assert.equal(await store.get(scope), token);
  await client.dispose();
});

test('a machine-coded 403 without a rotated token is an endpoint decision on identity endpoints: sent once', async () => {
  const requests = [];
  const fetch = async (url) => {
    const path = new URL(url).pathname;
    requests.push(path);
    if (path === '/v1/auth/csrf') return json({ token: 'csrf-x' }, 200, { 'x-csrf-token': 'csrf-x' });
    if (path === EMAIL) return json({ code: 'credential_rejected', message: 'rejected' }, 403);
    throw new Error(`unexpected ${path}`);
  };
  const client = createPlayerClient({ baseUrl, environmentId: env, fetch });

  await assert.rejects(client.session.signInEmail({ email: 'p@example.test', password: 'wrong' }), (error) => (
    error instanceof CrxError && error.kind === ErrorKind.Auth && error.status === 403 && error.code === 'credential_rejected'
  ));

  assert.equal(requests.filter((path) => path === EMAIL).length, 1, 'a coded 403 can only come from the endpoint, never from the CSRF layer');
  assert.equal(client.session.state.status, 'signedOut');
  await client.dispose();
});

test('account_banned on e-mail sign-up and on guest upgrade becomes banned, is sent once and keeps the bootstrap', async () => {
  const banned = () => ({ status: 403, body: { code: ACCOUNT_BANNED_CODE, message: 'account banned' } });

  const signUp = createServer({ routes: { [SIGN_UP]: banned } });
  const first = makeClient(signUp);
  await assert.rejects(first.session.signUpEmail({ ...upgradeInput }), (error) => error instanceof CrxError && error.code === 'account_banned' && error.status === 403);
  assert.equal(first.session.state.status, 'banned');
  assert.equal(signUp.to(SIGN_UP).length, 1);
  await first.dispose();

  const upgrade = createServer({ routes: { [UPGRADE]: banned } });
  const store = createMemoryGuestBootstrapStore();
  const second = makeClient(upgrade, { guestBootstrap: store });
  await second.session.signInGuest();
  const token = upgrade.to(GUEST)[0].body.bootstrap_token;
  await assert.rejects(second.session.upgradeGuest(upgradeInput), (error) => error instanceof CrxError && error.code === 'account_banned');
  assert.equal(second.session.state.status, 'banned');
  assert.equal(upgrade.to(UPGRADE).length, 1);
  await tick();
  assert.equal(await store.get(scope), token, 'a banned answer never deletes the capability');
  await second.dispose();
});
