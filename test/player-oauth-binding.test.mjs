import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import {
  createPlayerClient,
  OAUTH_PENDING_STORAGE_KEY,
  OAUTH_PENDING_TTL_MS,
  OAuthBindingCode,
  OAuthIntent,
} from '../dist/player.js';
import * as root from '../dist/index.js';
import { CrxError, ErrorKind } from '../dist/error.js';
import { fakeSessionStorage, withSessionStorage } from './fake-session-storage.mjs';

// SPEC-0196: Google-only player sign-in. G10 browser binding (`sessionStorage` pending record),
// linkOAuth, startIdentityTransfer, listIdentities and the removed e-mail/password surface.

const env = '00000000-0000-0000-0000-000000000001';
const player = '00000000-0000-0000-0000-000000000002';
const session = '00000000-0000-0000-0000-000000000003';
const baseUrl = 'https://api.example.test';
const callbackUrl = 'https://game.example.test/auth/callback';
const SESSION = '/v1/auth/session';
const SIGN_IN = '/v1/auth/sign-in/oauth/google';
const LINK = '/v1/auth/link/google';
const TRANSFER = '/v1/auth/identity-transfer/start/google';
const CALLBACK = '/v1/auth/callback/google';
const IDENTITIES = '/v1/auth/identities';
const TRANSFER_CODE = 'Xk9_transfer-CODE-0123456789abcdef';

function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** Open Play auth ucunu taklit eden sahte fetch: her istek kaydedilir, `routes` varsayılanları ezer. */
function createApi(routes = {}) {
  const requests = [];
  const defaults = {
    '/v1/auth/csrf': () => json({ token: 'csrf-1' }, 200, { 'x-csrf-token': 'csrf-1' }),
    [SIGN_IN]: (_request, count) => json({ url: `https://accounts.google.com/o/oauth2/v2/auth?state=state-signin-${count}`, state: `state-signin-${count}` }),
    [LINK]: (_request, count) => json({ url: `https://accounts.google.com/o/oauth2/v2/auth?state=state-link-${count}`, state: `state-link-${count}` }),
    [TRANSFER]: (_request, count) => json({ url: `https://accounts.google.com/o/oauth2/v2/auth?state=state-transfer-${count}`, state: `state-transfer-${count}` }),
    [CALLBACK]: () => json({ access_token: 'must-not-leak' }),
    [SESSION]: () => json({ environment_id: env, player_id: player, session_id: session, is_guest: false }),
    [IDENTITIES]: () => json({ player_id: player, identities: [{ provider: 'google', linked_at: '2026-10-29T12:00:00Z' }] }),
  };
  const api = {
    requests,
    to: (path) => requests.filter((entry) => entry.path === path),
    async fetch(url, options) {
      const parsed = new URL(url);
      const path = parsed.pathname;
      const body = typeof options.body === 'string' ? JSON.parse(options.body) : undefined;
      const request = { path, search: parsed.search, options, body };
      requests.push(request);
      const handler = routes[path] ?? defaults[path];
      if (!handler) throw new Error(`unexpected path ${path}`);
      return handler(request, requests.filter((entry) => entry.path === path).length);
    },
  };
  return api;
}

function makeClient(api) {
  return createPlayerClient({ baseUrl, environmentId: env, fetch: api.fetch });
}

function record(storage) {
  const raw = storage.map.get(OAUTH_PENDING_STORAGE_KEY);
  return raw === undefined ? undefined : JSON.parse(raw);
}

function seed(storage, fields) {
  storage.map.set(OAUTH_PENDING_STORAGE_KEY, JSON.stringify({ state: 'seeded-state', provider: 'google', intent: 'signin', startedAt: Date.now(), ...fields }));
}

async function withNow(value, body) {
  const original = Date.now;
  Date.now = () => value;
  try { return await body(); } finally { Date.now = original; }
}

const refusalOf = (kind, code) => (error) => error instanceof CrxError && error.kind === kind && error.code === code && error.status === null && error.attempts === 0;
const bigintSafe = (_key, value) => typeof value === 'bigint' ? value.toString() : value;

test('startOAuth writes exactly {state, provider, intent: signin, startedAt} under the stable key', async () => {
  const api = createApi();
  const client = makeClient(api);
  const storage = fakeSessionStorage();
  const before = Date.now();

  const result = await withSessionStorage(storage, () => client.session.startOAuth('google', callbackUrl));

  assert.equal(OAUTH_PENDING_STORAGE_KEY, 'crx-oauth-pending:v1');
  assert.equal(OAUTH_PENDING_TTL_MS, 600_000);
  assert.deepEqual([...storage.map.keys()], [OAUTH_PENDING_STORAGE_KEY]);
  const written = record(storage);
  assert.deepEqual(Object.keys(written).sort(), ['intent', 'provider', 'startedAt', 'state']);
  assert.equal(written.state, result.state);
  assert.equal(written.provider, 'google');
  assert.equal(written.intent, 'signin');
  assert.equal(written.intent, OAuthIntent.SignIn);
  assert.ok(Number.isInteger(written.startedAt) && written.startedAt >= before && written.startedAt <= Date.now());
  assert.deepEqual(api.to(SIGN_IN)[0].body, { callback_url: callbackUrl });
  assert.equal(client.session.state.status, 'signedOut');
  await client.dispose();
});

test('linkOAuth posts to the link route with the session cookie and writes intent link', async () => {
  const api = createApi();
  const client = makeClient(api);
  const storage = fakeSessionStorage();

  const result = await withSessionStorage(storage, async () => {
    await client.session.restore();
    return client.session.linkOAuth('google', callbackUrl);
  });

  const request = api.to(LINK)[0];
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.credentials, 'include');
  assert.equal(request.options.headers.get('x-crx-env'), env);
  assert.equal(request.options.headers.get('x-csrf-token'), 'csrf-1');
  assert.deepEqual(request.body, { callback_url: callbackUrl });
  assert.match(result.url, /^https:\/\/accounts\.google\.com\//);
  assert.deepEqual({ ...record(storage), startedAt: 0 }, { state: result.state, provider: 'google', intent: 'link', startedAt: 0 });
  assert.equal(client.session.state.status, 'authenticated', 'starting a link leaves the session untouched');
  await client.dispose();
});

test('startIdentityTransfer posts {callback_url, code}, needs no session and keeps the code out of the record', async () => {
  const api = createApi();
  const client = makeClient(api);
  const storage = fakeSessionStorage();

  const result = await withSessionStorage(storage, () => client.session.startIdentityTransfer('google', callbackUrl, TRANSFER_CODE));

  assert.equal(client.session.state.status, 'signedOut');
  assert.equal(api.to(SESSION).length, 0);
  const request = api.to(TRANSFER)[0];
  assert.equal(request.options.method, 'POST');
  assert.deepEqual(request.body, { callback_url: callbackUrl, code: TRANSFER_CODE });
  assert.equal(request.options.headers.get('x-csrf-token'), 'csrf-1');
  assert.deepEqual({ ...record(storage), startedAt: 0 }, { state: result.state, provider: 'google', intent: 'transfer', startedAt: 0 });
  assert.ok(![...storage.map.values()].some((value) => value.includes(TRANSFER_CODE)));
  assert.ok(!JSON.stringify(result).includes(TRANSFER_CODE));
  assert.ok(!JSON.stringify(client.session.state, bigintSafe).includes(TRANSFER_CODE));
  await client.dispose();
});

test('only the latest pending record is kept: a second start overwrites the first', async () => {
  const api = createApi();
  const client = makeClient(api);
  const storage = fakeSessionStorage();

  const first = await withSessionStorage(storage, () => client.session.startOAuth('google', callbackUrl));
  const second = await withSessionStorage(storage, () => client.session.startOAuth('google', callbackUrl));

  assert.notEqual(first.state, second.state);
  assert.equal(storage.map.size, 1);
  assert.equal(record(storage).state, second.state);
  await withSessionStorage(storage, () => assert.rejects(
    client.session.completeOAuth({ provider: 'google', code: 'code', state: first.state }),
    refusalOf(ErrorKind.Auth, OAuthBindingCode.Mismatch),
  ));
  assert.equal(api.to(CALLBACK).length, 0);
  await client.dispose();
});

test('start fails before any request when sessionStorage is unavailable, and when it cannot be written', async () => {
  const cases = [
    ['no storage at all', undefined, { window: true }],
    ['no window context', fakeSessionStorage(), { window: false }],
    ['getItem blocked', (() => { const storage = fakeSessionStorage(); storage.failures.get = true; return storage; })(), { window: true }],
  ];
  for (const [name, storage, options] of cases) {
    const api = createApi();
    const client = makeClient(api);
    await withSessionStorage(storage, () => assert.rejects(
      client.session.startOAuth('google', callbackUrl),
      refusalOf(ErrorKind.Storage, OAuthBindingCode.StorageUnavailable),
    ), options);
    assert.equal(api.requests.length, 0, `${name}: no csrf grant, no start request`);
    assert.equal(client.session.state.status, 'signedOut');
    await client.dispose();
  }

  // A write that fails after the server answered must not hand out an authorize URL nobody can complete.
  const api = createApi();
  const client = makeClient(api);
  const storage = fakeSessionStorage();
  storage.failures.set = true;
  await withSessionStorage(storage, () => assert.rejects(
    client.session.startOAuth('google', callbackUrl),
    refusalOf(ErrorKind.Storage, OAuthBindingCode.StorageUnavailable),
  ));
  assert.equal(storage.map.size, 0);
  await client.dispose();
});

test('completeOAuth refuses with NO request and keeps the prior state when the record is missing, mismatched, expired or corrupt', async () => {
  const startedAt = 1_800_000_000_000;
  const cases = [
    ['missing', (storage) => storage.map.clear(), OAuthBindingCode.Missing, ErrorKind.Auth],
    ['state mismatch', (storage) => seed(storage, { startedAt }), OAuthBindingCode.Mismatch, ErrorKind.Auth],
    ['provider mismatch', (storage) => seed(storage, { startedAt, state: 'callback-state', provider: 'github' }), OAuthBindingCode.Mismatch, ErrorKind.Auth],
    ['state is a prefix of the record', (storage) => seed(storage, { startedAt, state: 'callback-state-longer' }), OAuthBindingCode.Mismatch, ErrorKind.Auth],
    ['expired', (storage) => seed(storage, { startedAt: startedAt - OAUTH_PENDING_TTL_MS - 1, state: 'callback-state' }), OAuthBindingCode.Missing, ErrorKind.Auth],
    ['from the future', (storage) => seed(storage, { startedAt: startedAt + 1, state: 'callback-state' }), OAuthBindingCode.Missing, ErrorKind.Auth],
    ['not JSON', (storage) => storage.map.set(OAUTH_PENDING_STORAGE_KEY, 'not json'), OAuthBindingCode.Missing, ErrorKind.Auth],
    ['unknown intent', (storage) => seed(storage, { startedAt, state: 'callback-state', intent: 'merge' }), OAuthBindingCode.Missing, ErrorKind.Auth],
    ['startedAt is text', (storage) => seed(storage, { startedAt: String(startedAt), state: 'callback-state' }), OAuthBindingCode.Missing, ErrorKind.Auth],
    ['state is a number', (storage) => seed(storage, { startedAt, state: 7 }), OAuthBindingCode.Missing, ErrorKind.Auth],
  ];
  for (const priorSession of [false, true]) {
    for (const [name, arrange, code, kind] of cases) {
      const api = createApi();
      const client = makeClient(api);
      const storage = fakeSessionStorage();
      if (priorSession) await client.session.restore();
      const requestsBefore = api.requests.length;
      const stateBefore = client.session.state;
      arrange(storage);

      await withNow(startedAt, () => withSessionStorage(storage, () => assert.rejects(
        client.session.completeOAuth({ provider: 'google', code: 'callback-code', state: 'callback-state' }),
        refusalOf(kind, code),
      )));

      assert.equal(api.requests.length, requestsBefore, `${name}: not a single request`);
      assert.equal(api.to(CALLBACK).length, 0, name);
      assert.strictEqual(client.session.state, stateBefore, `${name}: state is exactly the prior state`);
      await client.dispose();
    }
  }
});

test('a mismatched callback does not burn the real pending record, an expired or corrupt one is discarded', async () => {
  const api = createApi();
  const client = makeClient(api);
  const storage = fakeSessionStorage();
  seed(storage, { state: 'real-state' });

  await withSessionStorage(storage, async () => {
    await assert.rejects(client.session.completeOAuth({ provider: 'google', code: 'forged', state: 'attacker-state' }), refusalOf(ErrorKind.Auth, OAuthBindingCode.Mismatch));
    assert.equal(record(storage).state, 'real-state', 'a forged callback must not destroy the legitimate flow');
    const done = await client.session.completeOAuth({ provider: 'google', code: 'real-code', state: 'real-state' });
    assert.equal(done.status, 'authenticated');
  });
  assert.equal(storage.map.size, 0);

  const stale = fakeSessionStorage();
  seed(stale, { state: 'old-state', startedAt: Date.now() - OAUTH_PENDING_TTL_MS - 5 });
  await withSessionStorage(stale, () => assert.rejects(client.session.completeOAuth({ provider: 'google', code: 'c', state: 'old-state' }), refusalOf(ErrorKind.Auth, OAuthBindingCode.Missing)));
  assert.equal(stale.map.size, 0, 'an expired record is cleaned up');

  const edge = fakeSessionStorage();
  seed(edge, { state: 'edge-state', startedAt: Date.now() - OAUTH_PENDING_TTL_MS + 1000 });
  await withSessionStorage(edge, async () => assert.equal((await client.session.completeOAuth({ provider: 'google', code: 'c', state: 'edge-state' })).status, 'authenticated'));
  await client.dispose();
});

test('completeOAuth fails closed with no request when sessionStorage is unavailable', async () => {
  const cases = [
    ['no storage', undefined, { window: true }],
    ['no window context', (() => { const storage = fakeSessionStorage(); seed(storage, { state: 'callback-state' }); return storage; })(), { window: false }],
    ['getItem blocked', (() => { const storage = fakeSessionStorage(); seed(storage, { state: 'callback-state' }); storage.failures.get = true; return storage; })(), { window: true }],
    ['removeItem blocked: single use cannot be guaranteed', (() => { const storage = fakeSessionStorage(); seed(storage, { state: 'callback-state' }); storage.failures.remove = true; return storage; })(), { window: true }],
  ];
  for (const [name, storage, options] of cases) {
    const api = createApi();
    const client = makeClient(api);
    await withSessionStorage(storage, () => assert.rejects(
      client.session.completeOAuth({ provider: 'google', code: 'callback-code', state: 'callback-state' }),
      refusalOf(ErrorKind.Storage, OAuthBindingCode.StorageUnavailable),
    ), options);
    assert.equal(api.requests.length, 0, `${name}: no request`);
    assert.equal(client.session.state.status, 'signedOut', name);
    await client.dispose();
  }
});

test('completeOAuth success removes the record BEFORE the callback request; replaying the call fails locally', async () => {
  const storage = fakeSessionStorage();
  let recordDuringCallback = 'not observed';
  const api = createApi({
    [CALLBACK]: () => { recordDuringCallback = storage.map.get(OAUTH_PENDING_STORAGE_KEY); return json({ access_token: 'must-not-leak' }); },
  });
  const client = makeClient(api);

  await withSessionStorage(storage, async () => {
    const started = await client.session.startGoogleOAuth(callbackUrl);
    const input = { provider: 'google', code: 'one-use-code', state: started.state };
    const authenticated = await client.session.completeOAuth(input);

    assert.equal(authenticated.status, 'authenticated');
    assert.equal(authenticated.playerId, player);
    assert.equal(recordDuringCallback, undefined, 'the record is spent before the network call');
    assert.equal(storage.map.size, 0);
    assert.equal(api.to(CALLBACK).length, 1);
    assert.equal(api.to(CALLBACK)[0].search, '?code=one-use-code&state=' + started.state);

    await assert.rejects(client.session.completeOAuth(input), refusalOf(ErrorKind.Auth, OAuthBindingCode.Missing));
    assert.equal(api.to(CALLBACK).length, 1, 'the replay never reached the network');
    assert.strictEqual(client.session.state, authenticated);
  });
  assert.ok(!JSON.stringify(client.session.state, bigintSafe).includes('must-not-leak'));
  await client.dispose();
});

test('a lost callback response stays UnknownOutcome and the spent record blocks a blind replay', async () => {
  const storage = fakeSessionStorage();
  seed(storage, { state: 'lost-state' });
  const api = createApi({
    [CALLBACK]: () => { throw new Error('connection reset'); },
    [SESSION]: () => json({ code: 'unauthenticated' }, 401),
  });
  const client = makeClient(api);

  await withSessionStorage(storage, async () => {
    await assert.rejects(
      client.session.completeOAuth({ provider: 'google', code: 'code', state: 'lost-state' }),
      (error) => error instanceof CrxError && error.kind === ErrorKind.UnknownOutcome && error.deliveryState === 'uncertain' && error.operation === 'oauth_callback',
    );
    assert.equal(client.session.state.status, 'reauthRequired');
    await assert.rejects(client.session.completeOAuth({ provider: 'google', code: 'code', state: 'lost-state' }), refusalOf(ErrorKind.Auth, OAuthBindingCode.Missing));
  });
  assert.equal(api.to(CALLBACK).length, 1);
  assert.equal(api.to(SESSION).length, 1);
  await client.dispose();
});

test('linkOAuth requires an authenticated SDK session and sends nothing otherwise', async () => {
  const api = createApi();
  const client = makeClient(api);
  const storage = fakeSessionStorage();
  await withSessionStorage(storage, async () => {
    await assert.rejects(client.session.linkOAuth('google', callbackUrl), (error) => error instanceof CrxError && error.kind === ErrorKind.Auth && error.status === null && error.attempts === 0);
    assert.equal(client.session.state.status, 'signedOut');
    assert.equal(api.requests.length, 0);
    assert.equal(storage.map.size, 0);
  });

  // reauthRequired is not a signed-in state either
  const stale = createApi({ [SESSION]: () => json({ code: 'unauthenticated' }, 500) });
  const reauth = makeClient(stale);
  await assert.rejects(reauth.session.restore());
  assert.equal(reauth.session.state.status, 'reauthRequired');
  const before = stale.requests.length;
  await withSessionStorage(fakeSessionStorage(), () => assert.rejects(reauth.session.linkOAuth('google', callbackUrl), (error) => error instanceof CrxError && error.kind === ErrorKind.Auth));
  assert.equal(stale.requests.length, before);
  await reauth.dispose();

  // a guest session may link
  const guestApi = createApi({ [SESSION]: () => json({ environment_id: env, player_id: player, session_id: session, is_guest: true }) });
  const guest = makeClient(guestApi);
  await withSessionStorage(fakeSessionStorage(), async () => {
    assert.equal((await guest.session.restore()).isGuest, true);
    assert.equal((await guest.session.linkOAuth('google', callbackUrl)).state, 'state-link-1');
  });
  await guest.dispose();
  await client.dispose();
});

test('link-intent completion: a refused link (409/422/429) leaves the session as it was; other intents keep the old mapping', async () => {
  for (const status of [409, 422, 429]) {
    const api = createApi({ [CALLBACK]: () => json({ code: 'conflict', message: 'already exists: account_already_linked' }, status) });
    const client = makeClient(api);
    const storage = fakeSessionStorage();
    await withSessionStorage(storage, async () => {
      const authenticated = await client.session.restore();
      const started = await client.session.linkOAuth('google', callbackUrl);
      await assert.rejects(
        client.session.completeOAuth({ provider: 'google', code: 'code', state: started.state }),
        (error) => error instanceof CrxError && error.kind === ErrorKind.Http && error.status === status,
      );
      assert.strictEqual(client.session.state, authenticated, `${status}: still the same authenticated session`);
      assert.equal(api.to(SESSION).length, 1, 'no extra probe after a definitive refusal');
    });
    await client.dispose();
  }

  const api = createApi({ [CALLBACK]: () => json({ code: 'conflict' }, 409) });
  const client = makeClient(api);
  await withSessionStorage(fakeSessionStorage(), async () => {
    const started = await client.session.startOAuth('google', callbackUrl);
    await assert.rejects(client.session.completeOAuth({ provider: 'google', code: 'code', state: started.state }), (error) => error.status === 409);
    assert.equal(client.session.state.status, 'reauthRequired', 'sign-in intent keeps the pre-SPEC-0196 mapping');
  });
  await client.dispose();

  const forbidden = createApi({ [CALLBACK]: () => json({}, 403) });
  const denied = makeClient(forbidden);
  await withSessionStorage(fakeSessionStorage(), async () => {
    const started = await denied.session.startOAuth('google', callbackUrl);
    await assert.rejects(denied.session.completeOAuth({ provider: 'google', code: 'code', state: started.state }), (error) => error.kind === ErrorKind.Auth && error.status === 403);
    assert.equal(denied.session.state.status, 'signedOut');
  });
  await denied.dispose();
});

test('listIdentities decodes the wire shape into camelCase and sends a credentialed, cache-free GET', async () => {
  const api = createApi({
    [IDENTITIES]: () => json({
      player_id: player,
      identities: [
        { provider: 'google', linked_at: '2026-10-29T12:00:00Z' },
        { provider: 'github', linked_at: '2026-10-30T08:15:30.123456+03:00', ignored_extra: 1 },
      ],
      extra_top_level: true,
    }, 200, { 'cache-control': 'private, no-store' }),
  });
  const client = makeClient(api);
  await client.session.restore();

  const result = await client.session.listIdentities();

  assert.deepEqual(result, {
    playerId: player,
    identities: [
      { provider: 'google', linkedAt: '2026-10-29T12:00:00Z' },
      { provider: 'github', linkedAt: '2026-10-30T08:15:30.123456+03:00' },
    ],
  });
  const request = api.to(IDENTITIES)[0];
  assert.equal(request.options.method, 'GET');
  assert.equal(request.options.credentials, 'include');
  assert.equal(request.options.cache, 'no-store');
  assert.equal(request.options.headers.get('x-crx-env'), env);
  assert.equal(request.options.headers.get('x-csrf-token'), null);
  assert.equal(api.to('/v1/auth/csrf').length, 0, 'a read needs no CSRF grant');
  await client.dispose();
});

test('listIdentities accepts an empty list and rejects every unexpected shape as Contract', async () => {
  const good = { provider: 'google', linked_at: '2026-10-29T12:00:00Z' };
  const bodies = [
    ['empty list is valid', { player_id: player, identities: [] }, true],
    ['root is an array', [], false],
    ['root is text', 'identities', false],
    ['missing player_id', { identities: [good] }, false],
    ['player_id is not a UUID', { player_id: 'player-1', identities: [good] }, false],
    ['player_id is a number', { player_id: 7, identities: [good] }, false],
    ['missing identities', { player_id: player }, false],
    ['identities is an object', { player_id: player, identities: good }, false],
    ['identities is null', { player_id: player, identities: null }, false],
    ['entry is text', { player_id: player, identities: ['google'] }, false],
    ['entry is an array', { player_id: player, identities: [[]] }, false],
    ['provider missing', { player_id: player, identities: [{ linked_at: good.linked_at }] }, false],
    ['provider is a number', { player_id: player, identities: [{ provider: 1, linked_at: good.linked_at }] }, false],
    ['provider has upper case', { player_id: player, identities: [{ provider: 'Google', linked_at: good.linked_at }] }, false],
    ['provider has a slash', { player_id: player, identities: [{ provider: 'google/../x', linked_at: good.linked_at }] }, false],
    ['linked_at missing', { player_id: player, identities: [{ provider: 'google' }] }, false],
    ['linked_at is a number', { player_id: player, identities: [{ provider: 'google', linked_at: 1761739200 }] }, false],
    ['linked_at is not RFC 3339', { player_id: player, identities: [{ provider: 'google', linked_at: 'yesterday' }] }, false],
    ['linked_at has no offset', { player_id: player, identities: [{ provider: 'google', linked_at: '2026-10-29T12:00:00' }] }, false],
    ['linked_at is an impossible date', { player_id: player, identities: [{ provider: 'google', linked_at: '2026-13-45T99:00:00Z' }] }, false],
    ['more than 64 entries', { player_id: player, identities: Array.from({ length: 65 }, () => good) }, false],
  ];
  for (const [name, body, ok] of bodies) {
    const api = createApi({ [IDENTITIES]: () => json(body) });
    const client = makeClient(api);
    if (ok) assert.deepEqual((await client.session.listIdentities()).identities, [], name);
    else await assert.rejects(client.session.listIdentities(), (error) => error instanceof CrxError && error.kind === ErrorKind.Contract, name);
    await client.dispose();
  }

  const notJson = makeClient(createApi({ [IDENTITIES]: () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }) }));
  await assert.rejects(notJson.session.listIdentities(), (error) => error.kind === ErrorKind.Contract);
  await notJson.dispose();
});

test('listIdentities surfaces 401 as Auth without touching the session state, and fences a changed scope', async () => {
  const unauthorized = createApi({ [IDENTITIES]: () => json({ code: 'unauthenticated' }, 401) });
  const client = makeClient(unauthorized);
  const authenticated = await client.session.restore();
  await assert.rejects(client.session.listIdentities(), (error) => error instanceof CrxError && error.kind === ErrorKind.Auth && error.status === 401);
  assert.strictEqual(client.session.state, authenticated);
  await client.dispose();

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const api = createApi({
    [IDENTITIES]: async () => { await gate; return json({ player_id: player, identities: [] }); },
    '/v1/auth/logout': () => new Response(null, { status: 204 }),
  });
  const fenced = makeClient(api);
  await fenced.session.restore();
  const pending = fenced.session.listIdentities();
  const settled = assert.rejects(pending, (error) => error instanceof CrxError && error.kind === ErrorKind.ScopeChanged);
  await new Promise((resolve) => setImmediate(resolve));
  await fenced.session.logout();
  release();
  await settled;
  await fenced.dispose();
});

test('startIdentityTransfer validates the code locally and never leaks it', async () => {
  const bad = ['', 'x'.repeat(129), 'has space', 'semi;colon', 'ünïcode', 'new\nline', 'slash/slash', 7, null, undefined, { toString: () => 'abc' }];
  for (const code of bad) {
    const api = createApi();
    const client = makeClient(api);
    await withSessionStorage(fakeSessionStorage(), () => assert.rejects(
      client.session.startIdentityTransfer('google', callbackUrl, code),
      (error) => error instanceof CrxError && error.kind === ErrorKind.Contract && error.status === null
        && error.message === 'Character Runtime SDK: contract' && !inspect(error).includes('x'.repeat(129)),
    ));
    assert.equal(api.requests.length, 0, 'an invalid code never reaches the network');
    await client.dispose();
  }
  const longest = 'A'.repeat(64) + '_-'.repeat(32);
  assert.equal(longest.length, 128);
  const accepted = createApi();
  const ok = makeClient(accepted);
  await withSessionStorage(fakeSessionStorage(), () => ok.session.startIdentityTransfer('google', callbackUrl, longest));
  assert.equal(accepted.to(TRANSFER)[0].body.code, longest);
  await ok.dispose();

  // Server refusals (JSON body that even echoes the code) never put the code into the error, state or storage.
  const storage = fakeSessionStorage();
  const api = createApi({
    [TRANSFER]: () => json({ code: 'invalid_transfer_code', message: `unknown code ${TRANSFER_CODE}`, reason: 'expired' }, 403, { 'x-csrf-token': 'csrf-rotated' }),
  });
  const client = makeClient(api);
  const seen = [];
  client.session.subscribe((state) => seen.push(state));
  await withSessionStorage(storage, () => assert.rejects(
    client.session.startIdentityTransfer('google', callbackUrl, TRANSFER_CODE),
    (error) => {
      const everything = [error.message, JSON.stringify(error), inspect(error, { depth: 6 }), String(error.stack ?? '').split('\n')[0]].join('|');
      assert.ok(!everything.includes(TRANSFER_CODE), 'the code is not in the error');
      assert.equal(error.kind, ErrorKind.Auth);
      assert.equal(error.status, 403);
      assert.equal(error.code, 'invalid_transfer_code');
      return true;
    },
  ));
  assert.equal(api.to(TRANSFER).length, 1, 'a wrong code is attempted once, not re-sent as a CSRF retry');
  assert.equal(storage.map.size, 0, 'a refused start writes no pending record');
  assert.ok(!JSON.stringify([client.session.state, seen], bigintSafe).includes(TRANSFER_CODE));
  assert.equal(client.session.state.status, 'signedOut');
  await client.dispose();
});

test('a plain 403 (CSRF layer) on identity-transfer start is re-sent exactly once with a fresh grant', async () => {
  let grants = 0;
  const api = createApi({
    '/v1/auth/csrf': () => { grants += 1; return json({ token: `csrf-${grants}` }, 200, { 'x-csrf-token': `csrf-${grants}` }); },
    [TRANSFER]: (request) => request.options.headers.get('x-csrf-token') === 'csrf-2'
      ? json({ url: 'https://accounts.google.com/o/oauth2/v2/auth?state=state-after-csrf', state: 'state-after-csrf' })
      : new Response('permission denied', { status: 403, headers: { 'content-type': 'text/plain' } }),
  });
  const client = makeClient(api);

  const result = await withSessionStorage(fakeSessionStorage(), () => client.session.startIdentityTransfer('google', callbackUrl, TRANSFER_CODE));

  assert.equal(result.state, 'state-after-csrf');
  assert.equal(api.to(TRANSFER).length, 2);
  assert.equal(grants, 2);
  await client.dispose();
});

test('a malformed start response writes no record and hands out nothing', async () => {
  for (const body of [{ url: 'http://accounts.google.com/', state: 's' }, { url: 'https://accounts.google.com/', state: '' }, { url: 7, state: 's' }, { state: 's' }]) {
    const api = createApi({ [SIGN_IN]: () => json(body) });
    const client = makeClient(api);
    const storage = fakeSessionStorage();
    await withSessionStorage(storage, () => assert.rejects(client.session.startOAuth('google', callbackUrl), (error) => error instanceof CrxError && error.kind === ErrorKind.Contract));
    assert.equal(storage.map.size, 0);
    await client.dispose();
  }
});

test('OAuthIntent is the single source of the serialized intents', () => {
  assert.deepEqual(Object.values(OAuthIntent).sort(), ['link', 'signin', 'transfer']);
  assert.deepEqual(Object.values(OAuthBindingCode).sort(), ['oauth_binding_mismatch', 'oauth_binding_missing', 'oauth_storage_unavailable']);
  assert.equal(root.OAuthIntent, OAuthIntent);
  assert.equal(root.OAuthBindingCode, OAuthBindingCode);
  assert.equal(root.OAUTH_PENDING_STORAGE_KEY, OAUTH_PENDING_STORAGE_KEY);
});

test('the OAuth methods stay on the public session API next to the e-mail ones; unlinkOAuth does not exist', async () => {
  // CHG-0774: SPEC-0196 S3/S4 were cancelled, so the e-mail/password surface is served again (see player-email-auth.test.mjs).
  const client = makeClient(createApi());
  for (const kept of ['startOAuth', 'startGoogleOAuth', 'linkOAuth', 'startIdentityTransfer', 'completeOAuth', 'completeGoogleOAuth', 'listIdentities', 'signInGuest']) {
    assert.equal(typeof client.session[kept], 'function', kept);
  }
  for (const restored of ['signUpEmail', 'signInEmail', 'upgradeGuest', 'changePassword', 'requestPasswordReset', 'resetPassword']) {
    assert.equal(typeof client.session[restored], 'function', restored);
  }
  assert.equal('unlinkOAuth' in client.session, false, 'unlinkOAuth must not exist');
  await client.dispose();
});
