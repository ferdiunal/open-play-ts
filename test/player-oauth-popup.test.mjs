import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createPlayerClient, OAuthPopupCode } from '../dist/player.js';
import * as root from '../dist/index.js';
import { base64UrlEncode, claimSecretDigest, createClaimSecret, OAuthPopupIntent } from '../dist/oauth-popup.js';
import { playerTokenStorageKey } from '../dist/player-tokens.js';
import { CrxError, ErrorKind } from '../dist/error.js';
import { baseUrl, bearerOf, createApi, env, envelope, json, player, sessionBody, storedTokens, tokenStorage, withBrowser } from './token-mode-helpers.mjs';

// SPEC-0240: signInWithPopup / linkWithPopup. A fake `window.open` and a fake fetch drive the whole flow; the claim secret
// is checked against Node's own SHA-256 so the wire contract (`claim_hash = base64url(SHA-256(secret bytes))`) is pinned.

const KEY = playerTokenStorageKey('https://api.example.test/api', env);
const START = '/v1/auth/oauth/popup/google';
const CLAIM = '/v1/auth/oauth/claim/google';
const PROVIDER_URL = 'https://accounts.google.com/o/oauth2/v2/auth?state=h1.state-1';
const FAST = { pollIntervalMs: 2, timeoutMs: 2000 };

/** Sahte pencere: `open` çağrılarını ve sahte açılır pencereyi kaydeder. */
function fakeWindow({ blocked = false } = {}) {
  const opens = [];
  const popups = [];
  return {
    opens,
    popups,
    open(...args) {
      opens.push(args);
      if (blocked) return null;
      const popup = { location: { href: 'about:blank' }, closed: false, closeCalls: 0, close() { this.closeCalls += 1; this.closed = true; } };
      popups.push(popup);
      return popup;
    },
  };
}

const startRoute = (extra = {}) => () => json({ url: PROVIDER_URL, state: 'h1.state-1', expires_in_secs: 600, ...extra });

function routes(extra = {}) {
  return {
    [START]: startRoute(),
    [CLAIM]: (_request, count) => count < 3 ? json({ status: 'pending' }, 202) : json(envelope(1)),
    '/v1/auth/session': () => json(sessionBody()),
    ...extra,
  };
}

function tokenClient(api, storage, extra = {}) {
  return createPlayerClient({ baseUrl, environmentId: env, fetch: api.fetch, auth: { mode: 'token', storage }, ...extra });
}

const rejection = async (promise) => { try { await promise; } catch (error) { return error; } assert.fail('expected a rejection'); };
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

test('a blocked popup throws popup_blocked before any request and leaves the session alone', async () => {
  const host = fakeWindow({ blocked: true });
  const api = createApi(routes());
  const client = tokenClient(api, tokenStorage());

  const error = await withBrowser({ open: (...args) => host.open(...args) }, () => rejection(client.session.signInWithPopup('google', FAST)));

  assert.ok(error instanceof CrxError);
  assert.equal(error.code, OAuthPopupCode.Blocked);
  assert.equal(error.code, 'popup_blocked');
  assert.equal(error.kind, ErrorKind.CapabilityUnavailable);
  assert.equal(error.status, null);
  assert.equal(error.attempts, 0);
  assert.equal(api.requests.length, 0, 'nothing is sent when the window cannot open');
  assert.equal(client.session.state.status, 'signedOut');
  assert.equal(root.OAuthPopupCode.Blocked, 'popup_blocked');
  await client.dispose();
});

test('the window opens synchronously, inside the call, with a blank url and the crx-oauth name', async () => {
  const host = fakeWindow();
  const api = createApi(routes());
  const client = tokenClient(api, tokenStorage());

  let pending;
  await withBrowser({ open: (...args) => host.open(...args) }, async () => {
    pending = client.session.signInWithPopup('google', FAST);
    // Still inside the same synchronous turn as the call: no await has run, yet the window is already open.
    assert.equal(host.opens.length, 1, 'window.open ran before the first await');
    assert.equal(api.requests.length, 0, 'and before any request');
    await pending;
  });

  const [url, name, features] = host.opens[0];
  assert.equal(url, '');
  assert.equal(name, 'crx-oauth');
  assert.match(features, /popup/);
  assert.ok(!/noopener|noreferrer/.test(features), 'noopener would make window.open return null and the window unusable');
  await client.dispose();
});

test('pending, pending, success: tokens are stored, the popup is pointed at the provider and closed, the claim is secret-bound', async () => {
  const host = fakeWindow();
  const api = createApi(routes());
  const storage = tokenStorage();
  const client = tokenClient(api, storage);

  const signedIn = await withBrowser({ open: (...args) => host.open(...args) }, () => client.session.signInWithPopup('google', FAST));

  assert.equal(signedIn.status, 'authenticated');
  assert.equal(signedIn.playerId, player);
  assert.equal(client.session.state.status, 'authenticated');
  assert.deepEqual(storedTokens(storage), { session_token: 's-1', refresh_token: 'r-1' });
  assert.deepEqual([...storage.map.keys()], [KEY]);

  const start = api.to(START)[0];
  assert.deepEqual(Object.keys(start.body).sort(), ['claim_hash', 'intent']);
  assert.equal(start.body.intent, 'sign_in');
  assert.equal(start.body.intent, OAuthPopupIntent.SignIn);
  assert.match(start.body.claim_hash, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(start.credentials, 'omit');
  assert.equal(start.headers.get('x-crx-env'), env);
  assert.equal(start.headers.get('x-csrf-token'), null);
  assert.equal(bearerOf(start), null, 'no session yet');

  const claims = api.to(CLAIM);
  assert.equal(claims.length, 3, 'two pending answers, then the envelope');
  for (const claim of claims) {
    assert.deepEqual(Object.keys(claim.body).sort(), ['claim_secret', 'state']);
    assert.equal(claim.body.state, 'h1.state-1');
    assert.equal(claim.body.claim_secret, claims[0].body.claim_secret, 'the same secret on every poll');
    assert.equal(claim.credentials, 'omit');
    assert.equal(claim.headers.get('x-csrf-token'), null, 'claim needs no CSRF header');
  }
  const secret = claims[0].body.claim_secret;
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/, '32 bytes as unpadded base64url');
  const bytes = Buffer.from(secret, 'base64url');
  assert.equal(bytes.length, 32);
  assert.equal(start.body.claim_hash, createHash('sha256').update(bytes).digest('base64url'), 'claim_hash = base64url(SHA-256(the 32 secret bytes))');
  assert.ok(!JSON.stringify(start.body).includes(secret), 'the secret itself is never sent to the start endpoint');

  assert.equal(api.to('/v1/auth/csrf').length, 0);
  assert.equal(bearerOf(api.to('/v1/auth/session')[0]), 'Bearer s-1', 'the stored tokens verify the session');
  assert.equal(host.popups.length, 1);
  assert.equal(host.popups[0].location.href, PROVIDER_URL, 'the popup is sent to the provider');
  assert.ok(host.popups[0].closeCalls >= 1, 'the popup is closed at the end');
  await client.dispose();
});

test('the session state is untouched while the player is in the window', async () => {
  const host = fakeWindow();
  const seen = [];
  const api = createApi(routes({ [CLAIM]: (_request, count) => { seen.push(client.session.state.status); return count < 3 ? json({ status: 'pending' }, 202) : json(envelope(1)); } }));
  const client = tokenClient(api, tokenStorage());

  await withBrowser({ open: (...args) => host.open(...args) }, () => client.session.signInWithPopup('google', FAST));

  assert.deepEqual(seen, ['signedOut', 'signedOut', 'signedOut']);
  await client.dispose();
});

test('timeout: a claim that stays pending rejects with Timeout, closes the popup and keeps the state', async () => {
  const host = fakeWindow();
  const api = createApi(routes({ [CLAIM]: () => json({ status: 'pending' }, 202) }));
  const storage = tokenStorage();
  const client = tokenClient(api, storage);

  const error = await withBrowser({ open: (...args) => host.open(...args) }, () => rejection(client.session.signInWithPopup('google', { pollIntervalMs: 5, timeoutMs: 60 })));

  assert.equal(error.kind, ErrorKind.Timeout);
  assert.ok(api.to(CLAIM).length >= 2, 'it polled until the deadline');
  assert.ok(host.popups[0].closeCalls >= 1);
  const polls = api.to(CLAIM).length;
  await sleep(30);
  assert.equal(api.to(CLAIM).length, polls, 'polling stops at the deadline');
  assert.equal(client.session.state.status, 'signedOut');
  assert.equal(storedTokens(storage), undefined);
  await client.dispose();
});

test('abort: the signal stops polling, rejects with Cancelled and closes the popup', async () => {
  const host = fakeWindow();
  const controller = new AbortController();
  const api = createApi(routes({ [CLAIM]: (_request, count) => { if (count === 2) controller.abort(); return json({ status: 'pending' }, 202); } }));
  const client = tokenClient(api, tokenStorage());

  const error = await withBrowser({ open: (...args) => host.open(...args) }, () => rejection(client.session.signInWithPopup('google', { ...FAST, signal: controller.signal })));

  assert.equal(error.kind, ErrorKind.Cancelled);
  assert.ok(host.popups[0].closeCalls >= 1);
  const polls = api.to(CLAIM).length;
  await sleep(30);
  assert.equal(api.to(CLAIM).length, polls, 'no claim is sent after the abort');
  assert.equal(client.session.state.status, 'signedOut');
  await client.dispose();
});

test('a signal that is already aborted never opens a window', async () => {
  const host = fakeWindow();
  const api = createApi(routes());
  const client = tokenClient(api, tokenStorage());
  const controller = new AbortController();
  controller.abort();

  const error = await withBrowser({ open: (...args) => host.open(...args) }, () => rejection(client.session.signInWithPopup('google', { ...FAST, signal: controller.signal })));

  assert.equal(error.kind, ErrorKind.Cancelled);
  assert.equal(host.opens.length, 0);
  assert.equal(api.requests.length, 0);
  await client.dispose();
});

test('a non-202 claim answer stops polling with the HTTP error and closes the popup', async () => {
  const host = fakeWindow();
  const api = createApi(routes({ [CLAIM]: (_request, count) => count < 2 ? json({ status: 'pending' }, 202) : json({ code: 'oauth_denied', message: 'do-not-leak' }, 403) }));
  const storage = tokenStorage();
  const client = tokenClient(api, storage);

  const error = await withBrowser({ open: (...args) => host.open(...args) }, () => rejection(client.session.signInWithPopup('google', FAST)));

  assert.ok(error instanceof CrxError);
  assert.equal(error.status, 403);
  assert.equal(error.kind, ErrorKind.Auth);
  assert.ok(!JSON.stringify(error).includes('do-not-leak'));
  assert.equal(api.to(CLAIM).length, 2, 'polling stops at the first non-202');
  assert.equal(api.to('/v1/auth/refresh').length, 0, 'a claim 401 is never answered with a refresh');
  assert.ok(host.popups[0].closeCalls >= 1);
  assert.equal(client.session.state.status, 'signedOut');
  assert.equal(storedTokens(storage), undefined);
  await client.dispose();
});

test('a transport failure while polling stops the flow as well (no blind retry of a possibly consumed claim)', async () => {
  const host = fakeWindow();
  const api = createApi(routes({ [CLAIM]: (_request, count) => { if (count === 2) throw new TypeError('network down'); return json({ status: 'pending' }, 202); } }));
  const client = tokenClient(api, tokenStorage());

  const error = await withBrowser({ open: (...args) => host.open(...args) }, () => rejection(client.session.signInWithPopup('google', FAST)));

  assert.equal(error.kind, ErrorKind.Network);
  assert.equal(api.to(CLAIM).length, 2);
  assert.ok(host.popups[0].closeCalls >= 1);
  await client.dispose();
});

test('start 409 oauth_handler_unavailable surfaces as a typed HTTP error: no claim, popup closed', async () => {
  const host = fakeWindow();
  const api = createApi(routes({ [START]: () => json({ code: 'oauth_handler_unavailable', message: 'not a studio address' }, 409) }));
  const client = tokenClient(api, tokenStorage());

  const error = await withBrowser({ open: (...args) => host.open(...args) }, () => rejection(client.session.signInWithPopup('google', FAST)));

  assert.equal(error.kind, ErrorKind.Http);
  assert.equal(error.status, 409);
  assert.equal(error.code, OAuthPopupCode.HandlerUnavailable);
  assert.equal(error.code, 'oauth_handler_unavailable');
  assert.equal(api.to(CLAIM).length, 0);
  assert.ok(host.popups[0].closeCalls >= 1);
  await client.dispose();
});

test('the start answer is validated: a non-https provider url or a malformed state is a contract error', async () => {
  for (const answer of [{ url: 'http://accounts.example.test/auth', state: 'h1.s' }, { url: PROVIDER_URL, state: 'bad state' }, { url: PROVIDER_URL }, {}]) {
    const host = fakeWindow();
    const api = createApi(routes({ [START]: () => json(answer) }));
    const client = tokenClient(api, tokenStorage());
    const error = await withBrowser({ open: (...args) => host.open(...args) }, () => rejection(client.session.signInWithPopup('google', FAST)));
    assert.equal(error.kind, ErrorKind.Contract, JSON.stringify(answer));
    assert.equal(host.popups[0].location.href, 'about:blank', 'a bad url is never loaded into the popup');
    assert.ok(host.popups[0].closeCalls >= 1);
    await client.dispose();
  }
});

test('linkWithPopup sends the link intent and the Bearer session on start and claim', async () => {
  const host = fakeWindow();
  const api = createApi(routes());
  const storage = tokenStorage({ key: KEY, session: 's-1', refresh: 'r-1' });
  const client = tokenClient(api, storage);
  await client.session.restore();

  const linked = await withBrowser({ open: (...args) => host.open(...args) }, () => client.session.linkWithPopup('google', FAST));

  assert.equal(linked.status, 'authenticated');
  const start = api.to(START)[0];
  assert.equal(start.body.intent, 'link');
  assert.equal(start.body.intent, OAuthPopupIntent.Link);
  assert.equal(bearerOf(start), 'Bearer s-1');
  assert.equal(start.credentials, 'omit');
  for (const claim of api.to(CLAIM)) assert.equal(bearerOf(claim), 'Bearer s-1', 'the claim proves the same player owns the session');
  assert.equal(api.to('/v1/auth/csrf').length, 0);
  assert.deepEqual(storedTokens(storage), { session_token: 's-1', refresh_token: 'r-1' });
  await client.dispose();
});

test('linkWithPopup refreshes an expired session once on the start call and then goes on', async () => {
  const host = fakeWindow();
  const api = createApi(routes({
    [START]: (request) => bearerOf(request) === 'Bearer s-2' ? json({ url: PROVIDER_URL, state: 'h1.state-1' }) : json({ code: 'unauthenticated' }, 401),
    '/v1/auth/refresh': () => json(envelope(2)),
    [CLAIM]: () => json(envelope(2)),
  }));
  const storage = tokenStorage({ key: KEY, session: 's-1', refresh: 'r-1' });
  const client = tokenClient(api, storage);
  await client.session.restore();

  await withBrowser({ open: (...args) => host.open(...args) }, () => client.session.linkWithPopup('google', FAST));

  assert.deepEqual(api.requests.map((request) => request.path).filter((path) => path !== '/v1/auth/session'), [START, '/v1/auth/refresh', START, CLAIM]);
  assert.equal(bearerOf(api.to(CLAIM)[0]), 'Bearer s-2');
  await client.dispose();
});

test('linkWithPopup without a session rejects with Auth, opens no window and sends nothing', async () => {
  const host = fakeWindow();
  const api = createApi(routes());
  const client = tokenClient(api, tokenStorage());

  const error = await withBrowser({ open: (...args) => host.open(...args) }, () => rejection(client.session.linkWithPopup('google', FAST)));

  assert.equal(error.kind, ErrorKind.Auth);
  assert.equal(error.status, null);
  assert.equal(host.opens.length, 0);
  assert.equal(api.requests.length, 0);
  await client.dispose();
});

test('cookie mode: start goes through the CSRF lane with cookies, the claim sends cookies and no CSRF header', async () => {
  const host = fakeWindow();
  const api = createApi(routes({ '/v1/auth/csrf': () => json({ token: 'csrf-1' }, 200, { 'x-csrf-token': 'csrf-1' }) }));
  const client = createPlayerClient({ baseUrl, environmentId: env, fetch: api.fetch });

  const signedIn = await withBrowser({ open: (...args) => host.open(...args) }, () => client.session.signInWithPopup('google', FAST));

  assert.equal(signedIn.status, 'authenticated');
  assert.equal(api.to('/v1/auth/csrf').length, 1);
  const start = api.to(START)[0];
  assert.equal(start.credentials, 'include');
  assert.equal(start.headers.get('x-csrf-token'), 'csrf-1');
  assert.equal(bearerOf(start), null);
  for (const claim of api.to(CLAIM)) {
    assert.equal(claim.credentials, 'include', 'the claim response sets the session cookies');
    assert.equal(claim.headers.get('x-csrf-token'), null);
    assert.equal(bearerOf(claim), null);
  }
  await client.dispose();
});

test('invalid options and providers are rejected before a window opens', async () => {
  const host = fakeWindow();
  const api = createApi(routes());
  const client = tokenClient(api, tokenStorage());

  await withBrowser({ open: (...args) => host.open(...args) }, async () => {
    for (const options of [{ pollIntervalMs: 0 }, { pollIntervalMs: 1.5 }, { timeoutMs: 0 }, { timeoutMs: 600_001 }, { pollIntervalMs: 60_001 }]) {
      const error = await rejection(client.session.signInWithPopup('google', options));
      assert.equal(error.kind, ErrorKind.Configuration, JSON.stringify(options));
    }
    assert.equal((await rejection(client.session.signInWithPopup('Google!'))).kind, ErrorKind.Contract);
  });

  assert.equal(host.opens.length, 0);
  assert.equal(api.requests.length, 0);
  await client.dispose();
});

test('without window.open (SSR/Node) the flow fails closed with a configuration error', async () => {
  const api = createApi(routes());
  const client = tokenClient(api, tokenStorage());
  assert.equal(globalThis.window, undefined);

  const error = await rejection(client.session.signInWithPopup('google', FAST));

  assert.equal(error.kind, ErrorKind.Configuration);
  assert.equal(api.requests.length, 0);
  await client.dispose();
});

test('disposing the client mid-flow stops polling and closes the popup', async () => {
  const host = fakeWindow();
  let client;
  const api = createApi(routes({ [CLAIM]: (_request, count) => { if (count === 2) void client.dispose(); return json({ status: 'pending' }, 202); } }));
  client = tokenClient(api, tokenStorage());

  const error = await withBrowser({ open: (...args) => host.open(...args) }, () => rejection(client.session.signInWithPopup('google', FAST)));

  assert.equal(error.kind, ErrorKind.Disposed);
  assert.ok(host.popups[0].closeCalls >= 1);
  const polls = api.to(CLAIM).length;
  await sleep(30);
  assert.equal(api.to(CLAIM).length, polls);
});

test('a popup that can no longer be navigated ends the flow with popup_blocked (no waiting for a result)', async () => {
  const popup = { get location() { throw new Error('window is gone'); }, close() {} };
  const api = createApi(routes());
  const client = tokenClient(api, tokenStorage());

  const error = await withBrowser({ open: () => popup }, () => rejection(client.session.signInWithPopup('google', FAST)));

  assert.equal(error.code, OAuthPopupCode.Blocked);
  assert.equal(api.to(CLAIM).length, 0);
  await client.dispose();
});

test('a failing popup.close() is ignored (the provider COOP may have severed the handle)', async () => {
  const host = { popup: undefined, open() { this.popup = { location: { href: '' }, close() { throw new Error('cross-origin'); } }; return this.popup; } };
  const api = createApi(routes());
  const client = tokenClient(api, tokenStorage());

  const signedIn = await withBrowser({ open: () => host.open() }, () => client.session.signInWithPopup('google', FAST));

  assert.equal(signedIn.status, 'authenticated');
  await client.dispose();
});

test('claim success but the session probe fails: reauthRequired and the error surfaces', async () => {
  const host = fakeWindow();
  const api = createApi(routes({ '/v1/auth/session': () => json({ code: 'unauthenticated' }, 401), '/v1/auth/refresh': () => json({ code: 'unauthenticated' }, 401) }));
  const client = tokenClient(api, tokenStorage());

  const error = await withBrowser({ open: (...args) => host.open(...args) }, () => rejection(client.session.signInWithPopup('google', FAST)));

  assert.equal(error.kind, ErrorKind.Auth);
  assert.equal(client.session.state.status, 'reauthRequired');
  await client.dispose();
});

test('helpers: base64url without padding and a 32-byte secret whose digest matches Node SHA-256', async () => {
  assert.equal(base64UrlEncode(new Uint8Array([0xfb, 0xff, 0xfe])), '-__-');
  assert.equal(base64UrlEncode(new Uint8Array([1])), 'AQ');
  assert.equal(base64UrlEncode(new Uint8Array([1, 2])), 'AQI');
  assert.equal(base64UrlEncode(new Uint8Array(0)), '');
  const secret = createClaimSecret();
  assert.equal(secret.length, 32);
  assert.notDeepEqual(createClaimSecret(), secret, 'every flow gets a fresh secret');
  assert.equal(await claimSecretDigest(secret), createHash('sha256').update(secret).digest('base64url'));
});
