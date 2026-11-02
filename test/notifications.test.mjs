// SPEC-0224 T23: `client.notifications` — web push registration, inbox and logout hook over the existing player
// endpoints. Browser globals (`navigator`, `Notification`, `PushManager`, `localStorage`) are faked per test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createPlayerClient } from '../dist/player.js';
import { CrxError, ErrorKind } from '../dist/error.js';

const env = '00000000-0000-0000-0000-000000000001';
const player = '00000000-0000-0000-0000-000000000002';
const session = '00000000-0000-0000-0000-000000000003';
const baseUrl = 'https://api.example.test';
const STORAGE_KEY = `crx-webpush:${baseUrl}:${env}`;
const DEVICE_ID = '00000000-0000-0000-0000-0000000000d1';
const NOTE_ID = '00000000-0000-0000-0000-0000000000a1';

const FCM = { apiKey: 'AIzaDemo', projectId: 'demo', appId: '1:1:web:a', messagingSenderId: '123', vapidPublicKey: 'BVapid' };
const CONFIG_FCM = { fcm: FCM, oneSignal: null };
const CONFIG_ONESIGNAL = { fcm: null, oneSignal: { appId: 'os-app' } };
const CONFIG_BOTH = { fcm: FCM, oneSignal: { appId: 'os-app' } };
const CONFIG_NONE = { fcm: null, oneSignal: null };

function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function deviceBody(provider = 'fcm') {
  return { id: DEVICE_ID, registration: 'created', provider, platform: 'web', app_key: null, created_at: '2026-11-01T10:00:00Z' };
}

function noteWire(extra = {}) {
  return {
    id: NOTE_ID,
    template_key: 'level_up',
    template_version: 3,
    title: 'Level up',
    body: 'You reached 5',
    data: { level: 5 },
    channel: 'both',
    status: 'sent',
    created_at: '2026-11-01T10:00:00Z',
    sent_at: '2026-11-01T10:00:01Z',
    read_at: null,
    ...extra,
  };
}

/** Fake host: csrf grants, session probe, then per-path routes (`METHOD /path` keys win over `/path`). */
function fakeHost(routes = {}) {
  const host = { requests: [], grants: 0 };
  host.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    const entry = { path: parsed.pathname, search: parsed.search, method: options.method ?? 'GET', headers: options.headers, body: options.body, options };
    host.requests.push(entry);
    const route = routes[`${entry.method} ${entry.path}`] ?? routes[entry.path];
    if (route) return route(entry, host);
    if (entry.path === '/v1/auth/csrf') {
      const token = `grant-${++host.grants}`;
      return json({ token }, 200, { 'x-csrf-token': token });
    }
    if (entry.path === '/v1/auth/session') return json({ environment_id: env, player_id: player, session_id: session });
    if (entry.path === '/v1/auth/logout') return new Response(null, { status: 204 });
    throw new Error(`unexpected request: ${entry.method} ${entry.path}`);
  };
  host.api = () => host.requests.filter((entry) => entry.path !== '/v1/auth/csrf' && entry.path !== '/v1/auth/session');
  host.paths = () => host.api().map((entry) => `${entry.method} ${entry.path}${entry.search}`);
  return host;
}

async function signedIn(host) {
  const client = createPlayerClient({ baseUrl, environmentId: env, fetch: host.fetch });
  const state = await client.session.restore();
  assert.equal(state.status, 'authenticated');
  return client;
}

function fakeStorage({ throwing = false } = {}) {
  const map = new Map();
  const guard = () => { if (throwing) throw new Error('storage blocked'); };
  return {
    map,
    getItem(key) { guard(); return map.get(key) ?? null; },
    setItem(key, value) { guard(); map.set(key, String(value)); },
    removeItem(key) { guard(); map.delete(key); },
  };
}

/** Defines browser globals for `body` and restores the originals afterwards. */
async function withBrowser({ permission = 'granted', requested = 'granted', userActive, storage = fakeStorage(), supported = true, calls = {} } = {}, body) {
  const names = ['navigator', 'Notification', 'PushManager', 'localStorage'];
  const saved = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const set = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true, enumerable: true });
  const navigator = supported ? { serviceWorker: {}, ...(userActive === undefined ? {} : { userActivation: { isActive: userActive } }) } : {};
  set('navigator', navigator);
  if (supported) {
    set('PushManager', class PushManager {});
    const notification = {
      permission,
      requestPermission: async () => { calls.requestPermission = (calls.requestPermission ?? 0) + 1; notification.permission = requested; return requested; },
    };
    set('Notification', notification);
  } else {
    set('PushManager', undefined);
    set('Notification', undefined);
  }
  set('localStorage', storage);
  try {
    return await body(storage);
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

const configRoute = (config = CONFIG_FCM) => () => json(config, 200, { 'cache-control': 'no-store' });
const registerRoute = (provider = 'fcm') => () => json(deviceBody(provider));

async function rejection(promise) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof CrxError, `expected CrxError, got ${error}`);
    return error;
  }
  assert.fail('expected rejection');
}

test('enable_registers_a_web_token_once_and_reports_unchanged_on_repeat', async () => {
  const host = fakeHost({ '/v1/push/config': configRoute(), 'POST /v1/devices': registerRoute() });
  const client = await signedIn(host);
  await withBrowser({}, async (storage) => {
    let sourceCalls = 0;
    const tokenSource = async (config) => { sourceCalls += 1; assert.deepEqual(config.fcm, FCM); return 'web-token-1'; };
    assert.deepEqual(await client.notifications.enableWebPush({ tokenSource }), { status: 'registered' });
    assert.deepEqual(await client.notifications.enableWebPush({ tokenSource }), { status: 'unchanged' });
    assert.equal(sourceCalls, 2);
    const registrations = host.api().filter((entry) => entry.method === 'POST');
    assert.equal(registrations.length, 1);
    assert.deepEqual(JSON.parse(registrations[0].body), { platform: 'web', provider: 'fcm', token: 'web-token-1' });
    assert.ok(registrations[0].headers.get('x-csrf-token'), 'POST carries the CSRF token');
    const stored = storage.map.get(STORAGE_KEY);
    assert.ok(stored, 'fingerprint stored under crx-webpush:<origin>:<environmentId>');
    assert.equal(stored.includes('web-token-1'), false, 'the raw token is never persisted');
  });
});

test('token_change_registers_again', async () => {
  const host = fakeHost({ '/v1/push/config': configRoute(), 'POST /v1/devices': registerRoute() });
  const client = await signedIn(host);
  await withBrowser({}, async () => {
    assert.equal((await client.notifications.enableWebPush({ tokenSource: async () => 'tok-a' })).status, 'registered');
    assert.equal((await client.notifications.enableWebPush({ tokenSource: async () => 'tok-b' })).status, 'registered');
    assert.equal((await client.notifications.enableWebPush({ tokenSource: async () => 'tok-b' })).status, 'unchanged');
    assert.equal(host.api().filter((entry) => entry.method === 'POST').length, 2);
  });
});

test('unsupported_browser_reports_unsupported', async () => {
  const host = fakeHost({ '/v1/push/config': configRoute() });
  const client = await signedIn(host);
  await withBrowser({ supported: false }, async () => {
    let called = false;
    const result = await client.notifications.enableWebPush({ tokenSource: async () => { called = true; return 't'; } });
    assert.deepEqual(result, { status: 'unsupported' });
    assert.equal(called, false);
    assert.equal(host.api().length, 0, 'no network call');
  });
});

test('denied_permission_reports_permission_denied_without_calling_token_source', async () => {
  const host = fakeHost({ '/v1/push/config': configRoute() });
  const client = await signedIn(host);
  await withBrowser({ permission: 'denied' }, async () => {
    let called = false;
    const result = await client.notifications.enableWebPush({ tokenSource: async () => { called = true; return 't'; } });
    assert.deepEqual(result, { status: 'permission_denied' });
    assert.equal(called, false);
  });
  // The user refusing the prompt maps the same way.
  const calls = {};
  await withBrowser({ permission: 'default', requested: 'denied', userActive: true, calls }, async () => {
    const result = await client.notifications.enableWebPush({ tokenSource: async () => 't' });
    assert.deepEqual(result, { status: 'permission_denied' });
    assert.equal(calls.requestPermission, 1);
  });
});

test('default_permission_without_user_activation_reports_needs_user_gesture', async () => {
  const host = fakeHost({ '/v1/push/config': configRoute() });
  const client = await signedIn(host);
  const calls = {};
  await withBrowser({ permission: 'default', userActive: false, calls }, async () => {
    const result = await client.notifications.enableWebPush({ tokenSource: async () => 't' });
    assert.deepEqual(result, { status: 'needs_user_gesture' });
    assert.equal(calls.requestPermission, undefined, 'the prompt is never requested without a gesture');
  });
  // No userActivation API: continue and ask.
  const asked = {};
  const host2 = fakeHost({ '/v1/push/config': configRoute(), 'POST /v1/devices': registerRoute() });
  const client2 = await signedIn(host2);
  await withBrowser({ permission: 'default', calls: asked }, async () => {
    const result = await client2.notifications.enableWebPush({ tokenSource: async () => 't' });
    assert.deepEqual(result, { status: 'registered' });
    assert.equal(asked.requestPermission, 1);
  });
});

test('no_configured_provider_reports_not_configured', async () => {
  const host = fakeHost({ '/v1/push/config': configRoute(CONFIG_NONE) });
  const client = await signedIn(host);
  await withBrowser({}, async () => {
    let called = false;
    const result = await client.notifications.enableWebPush({ tokenSource: async () => { called = true; return 't'; } });
    assert.deepEqual(result, { status: 'not_configured' });
    assert.equal(called, false);
    // An explicitly requested provider that is not configured is not_configured too.
    const explicit = await client.notifications.enableWebPush({ provider: 'one_signal', tokenSource: async () => 't' });
    assert.deepEqual(explicit, { status: 'not_configured' });
  });
});

test('provider_is_inferred_only_when_exactly_one_is_configured', async () => {
  const hostBoth = fakeHost({ '/v1/push/config': configRoute(CONFIG_BOTH), 'POST /v1/devices': (entry) => json(deviceBody(JSON.parse(entry.body).provider)) });
  const both = await signedIn(hostBoth);
  await withBrowser({}, async () => {
    let called = false;
    assert.deepEqual(await both.notifications.enableWebPush({ tokenSource: async () => { called = true; return 't'; } }), { status: 'provider_required' });
    assert.equal(called, false);
    assert.deepEqual(await both.notifications.enableWebPush({ provider: 'one_signal', tokenSource: async () => 'os-token' }), { status: 'registered' });
    assert.equal(JSON.parse(hostBoth.api().filter((entry) => entry.method === 'POST').at(-1).body).provider, 'one_signal');
  });
  const hostOs = fakeHost({ '/v1/push/config': configRoute(CONFIG_ONESIGNAL), 'POST /v1/devices': registerRoute('one_signal') });
  const os = await signedIn(hostOs);
  await withBrowser({}, async () => {
    assert.deepEqual(await os.notifications.enableWebPush({ tokenSource: async () => 'os-token' }), { status: 'registered' });
    assert.equal(JSON.parse(hostOs.api().filter((entry) => entry.method === 'POST')[0].body).provider, 'one_signal');
  });
});

test('local_storage_that_throws_still_registers_every_time', async () => {
  const host = fakeHost({ '/v1/push/config': configRoute(), 'POST /v1/devices': registerRoute() });
  const client = await signedIn(host);
  await withBrowser({ storage: fakeStorage({ throwing: true }) }, async () => {
    const tokenSource = async () => 'web-token-1';
    assert.equal((await client.notifications.enableWebPush({ tokenSource })).status, 'registered');
    assert.equal((await client.notifications.enableWebPush({ tokenSource })).status, 'registered');
    assert.equal(host.api().filter((entry) => entry.method === 'POST').length, 2);
  });
  // No localStorage at all behaves the same.
  const host2 = fakeHost({ '/v1/push/config': configRoute(), 'POST /v1/devices': registerRoute() });
  const client2 = await signedIn(host2);
  await withBrowser({ storage: undefined }, async () => {
    assert.equal((await client2.notifications.enableWebPush({ tokenSource: async () => 't' })).status, 'registered');
  });
});

test('logout_unregisters_the_device_before_ending_the_session', async () => {
  const host = fakeHost({
    '/v1/push/config': configRoute(),
    'POST /v1/devices': registerRoute(),
    'DELETE /v1/devices/web%20token%2F1': () => new Response(null, { status: 204 }),
  });
  const client = await signedIn(host);
  await withBrowser({}, async (storage) => {
    assert.equal((await client.notifications.enableWebPush({ tokenSource: async () => 'web token/1' })).status, 'registered');
    const state = await client.session.logout();
    assert.equal(state.status, 'signedOut');
    const order = host.paths();
    const del = order.findIndex((entry) => entry.startsWith('DELETE /v1/devices/'));
    const out = order.findIndex((entry) => entry === 'POST /v1/auth/logout');
    assert.ok(del >= 0 && out >= 0 && del < out, `device delete must precede logout: ${order.join(' | ')}`);
    assert.equal(order[del], 'DELETE /v1/devices/web%20token%2F1?provider=fcm');
    assert.equal(storage.map.has(STORAGE_KEY), false, 'fingerprint forgotten so the next login registers again');
  });
});

test('logout_survives_a_failing_device_delete', async () => {
  for (const failure of [
    () => { throw new TypeError('network down'); },
    () => new Response('unauthorized', { status: 401, headers: { 'content-type': 'text/plain' } }),
  ]) {
    const host = fakeHost({
      '/v1/push/config': configRoute(),
      'POST /v1/devices': registerRoute(),
      'DELETE /v1/devices/tok': failure,
    });
    const client = await signedIn(host);
    await withBrowser({}, async (storage) => {
      assert.equal((await client.notifications.enableWebPush({ tokenSource: async () => 'tok' })).status, 'registered');
      const state = await client.session.logout();
      assert.equal(state.status, 'signedOut');
      assert.ok(host.paths().includes('POST /v1/auth/logout'), 'logout still sent');
      assert.equal(storage.map.has(STORAGE_KEY), false);
    });
  }
});

test('logout_without_a_registered_device_sends_no_device_delete', async () => {
  const host = fakeHost();
  const client = await signedIn(host);
  await client.session.logout();
  assert.deepEqual(host.paths(), ['POST /v1/auth/logout']);
});

test('disable_web_push_unregisters_and_is_a_noop_without_a_device', async () => {
  const host = fakeHost({
    '/v1/push/config': configRoute(),
    'POST /v1/devices': registerRoute(),
    'DELETE /v1/devices/tok': () => new Response(null, { status: 204 }),
  });
  const client = await signedIn(host);
  await withBrowser({}, async (storage) => {
    await client.notifications.disableWebPush();
    assert.equal(host.api().length, 0, 'no device, no request');
    await client.notifications.enableWebPush({ tokenSource: async () => 'tok' });
    await client.notifications.disableWebPush();
    assert.equal(host.paths().at(-1), 'DELETE /v1/devices/tok?provider=fcm');
    assert.equal(storage.map.has(STORAGE_KEY), false);
    // After a disable, enabling the same token registers again (the server row was revoked).
    assert.equal((await client.notifications.enableWebPush({ tokenSource: async () => 'tok' })).status, 'registered');
  });
});

test('inbox_and_mark_read_use_the_existing_endpoints_with_csrf_on_the_post', async () => {
  const host = fakeHost({
    'GET /v1/notifications': () => json({ items: [noteWire()], next_cursor: '1730000000000-abc' }),
    [`POST /v1/notifications/${NOTE_ID}/read`]: () => json(noteWire({ status: 'read', read_at: '2026-11-01T10:05:00Z' })),
  });
  const client = await signedIn(host);
  const page = await client.notifications.inbox({ status: 'sent', cursor: 'c1', limit: 20 });
  const read = host.api()[0];
  assert.equal(read.method, 'GET');
  assert.equal(read.search, '?status=sent&limit=20&cursor=c1');
  assert.equal(read.headers.get('x-csrf-token'), null, 'reads carry no CSRF token');
  assert.equal(page.nextCursor, '1730000000000-abc');
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].id, NOTE_ID);
  assert.equal(page.items[0].templateKey, 'level_up');
  assert.equal(page.items[0].templateVersion, 3);
  assert.equal(page.items[0].createdAt, '2026-11-01T10:00:00Z');
  assert.equal(page.items[0].readAt, null);
  assert.equal(page.items[0].data.level, 5n, 'integers stay lossless bigints like everywhere in the SDK');
  await client.notifications.markRead(NOTE_ID);
  const post = host.api().at(-1);
  assert.equal(post.method, 'POST');
  assert.equal(post.path, `/v1/notifications/${NOTE_ID}/read`);
  assert.ok(post.headers.get('x-csrf-token'), 'POST carries the CSRF token');
  await rejection(client.notifications.markRead('not-a-uuid'));
  await rejection(client.notifications.inbox({ limit: 0 }));
  await rejection(client.notifications.inbox({ status: 'bogus' }));
});

test('register_and_unregister_errors_surface_as_crx_error', async () => {
  const host = fakeHost({
    'POST /v1/devices': () => new Response('bad', { status: 400, headers: { 'content-type': 'text/plain' } }),
    'DELETE /v1/devices/gone': () => new Response('missing', { status: 404, headers: { 'content-type': 'text/plain' } }),
    '/v1/push/config': () => new Response('boom', { status: 500, headers: { 'content-type': 'text/plain' } }),
  });
  const client = await signedIn(host);
  const registerError = await rejection(client.notifications.registerDevice({ provider: 'fcm', platform: 'web', token: 't' }));
  assert.equal(registerError.status, 400);
  const unregisterError = await rejection(client.notifications.unregisterDevice({ provider: 'fcm', token: 'gone' }));
  assert.equal(unregisterError.status, 404);
  const configError = await rejection(client.notifications.getPushConfig());
  assert.equal(configError.status, 500);
  await rejection(client.notifications.registerDevice({ provider: 'bogus', platform: 'web', token: 't' }));
  await rejection(client.notifications.registerDevice({ provider: 'fcm', platform: 'web', token: '' }));
});

test('get_push_config_decodes_and_works_signed_out', async () => {
  const host = fakeHost({ '/v1/push/config': configRoute(CONFIG_BOTH) });
  const client = createPlayerClient({ baseUrl, environmentId: env, fetch: host.fetch });
  const config = await client.notifications.getPushConfig();
  assert.deepEqual(config, CONFIG_BOTH);
  assert.equal(host.requests[0].headers.get('x-crx-env'), env);
  const bad = fakeHost({ '/v1/push/config': () => json({ fcm: { apiKey: 1 }, oneSignal: null }) });
  const badClient = createPlayerClient({ baseUrl, environmentId: env, fetch: bad.fetch });
  const error = await rejection(badClient.notifications.getPushConfig());
  assert.equal(error.kind, ErrorKind.Contract);
});

test('no_new_runtime_dependency', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.dependencies, { 'lossless-json': '4.3.1' });
  assert.deepEqual(manifest.bundledDependencies, ['lossless-json']);
  assert.equal(manifest.version, '0.1.15', 'the integration release (CHG-0820) carries SDK 0.1.15');
});
