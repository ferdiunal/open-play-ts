// SPEC-0249 K5: oyuncunun günlük giriş ödülü yüzeyi (`player.loginReward.status` / `player.loginReward.claim`) çerez oturumuyla.
// Gövdeler Rust tel biçimini (`PlayerLoginRewardStatus`, `PlayerLoginRewardClaim`) yansıtır: alanlar snake_case, tutarlar en küçük birimdedir ve
// SDK'da HER ZAMAN `bigint`'tir. Çözücüler sıkıdır: bilinmeyen alan, eksik alan, ondalık ya da sınır dışı sayı, bilinmeyen ödül türü sözleşme ihlalidir.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlayerClient } from '../dist/player.js';
import { CrxError, ErrorKind } from '../dist/error.js';

const env = '0192f3a0-0000-7000-8000-00000000e002';
const baseUrl = 'https://api.example.test';
const EVENT = '00000000-0000-4000-8000-0000000000e1';
const TX = '00000000-0000-4000-8000-0000000000e2';
const isContract = (error) => error instanceof CrxError && error.kind === ErrorKind.Contract;

const statusBody = (extra = {}) => ({
  configured: true,
  claimed_today: false,
  period_date: '2026-11-14',
  current_streak: 3,
  streak_alive: true,
  next_streak_day: 4,
  next_rewards: [{ type: 'currency', key: 'credit', amount: 1100 }],
  config_version: 2,
  ...extra,
});
const claimBody = (extra = {}) => ({
  period_date: '2026-11-14',
  streak_day: 4,
  rewards: [{ type: 'currency', key: 'credit', amount: 1100 }],
  replayed: false,
  event_id: EVENT,
  tx_id: TX,
  ...extra,
});

function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
}
/** Her isteği kaydeder; `/v1/auth/csrf` `grant-N` verir; ödül uçları `rewards` ile cevaplanır. */
function host(rewards) {
  const calls = [];
  let grants = 0;
  const fetch = async (url, init) => {
    const u = new URL(String(url));
    const headers = new Headers(init.headers);
    const call = { url: String(url), path: u.pathname, method: init.method, headers, body: init.body === undefined ? undefined : JSON.parse(init.body), credentials: init.credentials };
    calls.push(call);
    if (u.pathname === '/v1/auth/csrf') return json({ token: `grant-${++grants}` });
    return rewards(call, calls.filter((c) => c.path !== '/v1/auth/csrf').length);
  };
  return { calls, client: createPlayerClient({ baseUrl, environmentId: env, fetch }) };
}
const rewardCalls = (calls) => calls.filter((call) => call.path.startsWith('/v1/player/login-reward'));

test('status_decodes_camel_case_view_with_bigint_amounts', async () => {
  const { client, calls } = host(() => json(statusBody()));
  const status = await client.loginReward.status();
  const [call] = rewardCalls(calls);
  assert.equal(call.path, '/v1/player/login-reward');
  assert.equal(call.method, 'GET');
  assert.equal(call.credentials, 'include');
  assert.equal(call.headers.get('x-crx-env'), env);
  assert.deepEqual(status, {
    configured: true,
    claimedToday: false,
    periodDate: '2026-11-14',
    currentStreak: 3,
    streakAlive: true,
    nextStreakDay: 4,
    nextRewards: [{ type: 'currency', key: 'credit', amount: 1100n }],
    configVersion: 2n,
  });
  assert.equal(typeof status.nextRewards[0].amount, 'bigint');
});

test('status_reports_the_unconfigured_state_without_an_error', async () => {
  const { client } = host(() => json(statusBody({ configured: false, current_streak: 0, streak_alive: false, next_streak_day: 1, next_rewards: [], config_version: 0 })));
  const status = await client.loginReward.status();
  assert.equal(status.configured, false);
  assert.equal(status.currentStreak, 0);
  assert.equal(status.streakAlive, false);
  assert.deepEqual(status.nextRewards, []);
  assert.equal(status.configVersion, 0n);
});

test('status_amounts_beyond_the_safe_integer_range_stay_exact', async () => {
  // Gövde ham metindir: JSON.parse 2^63-1'i yuvarlardı, SDK kayıpsız okur.
  const raw = '{"configured":true,"claimed_today":true,"period_date":"2026-11-14","current_streak":1,"streak_alive":true,"next_streak_day":2,"next_rewards":[{"type":"currency","key":"credit","amount":9223372036854775807}],"config_version":1}';
  const fetch = async (url) => (new URL(String(url)).pathname === '/v1/auth/csrf' ? json({ token: 'g' }) : new Response(raw, { status: 200, headers: { 'content-type': 'application/json' } }));
  const client = createPlayerClient({ baseUrl, environmentId: env, fetch });
  const status = await client.loginReward.status();
  assert.equal(status.nextRewards[0].amount, 9223372036854775807n);
});

test('status_decoder_is_strict', async () => {
  const bad = [
    statusBody({ extra_field: 1 }),
    (() => { const body = statusBody(); delete body.streak_alive; return body; })(),
    statusBody({ claimed_today: 'no' }),
    statusBody({ period_date: '14.11.2026' }),
    statusBody({ current_streak: 1.5 }),
    statusBody({ current_streak: -1 }),
    statusBody({ next_streak_day: 0 }),
    statusBody({ next_rewards: [{ type: 'item', key: 'x', amount: 1 }] }),
    statusBody({ next_rewards: [{ type: 'currency', key: 'credit', amount: 0 }] }),
    statusBody({ next_rewards: [{ type: 'currency', key: 'credit', amount: 1, extra: true }] }),
    statusBody({ next_rewards: 'none' }),
    statusBody({ config_version: -1 }),
  ];
  for (const body of bad) {
    const { client } = host(() => json(body));
    await assert.rejects(client.loginReward.status(), isContract, JSON.stringify(body));
  }
});

test('claim_carries_the_csrf_header_and_decodes_the_receipt', async () => {
  const { client, calls } = host(() => json(claimBody()));
  const claim = await client.loginReward.claim();
  const [call] = rewardCalls(calls);
  assert.equal(call.path, '/v1/player/login-reward/claim');
  assert.equal(call.method, 'POST');
  assert.equal(call.credentials, 'include');
  assert.equal(call.headers.get('x-csrf-token'), 'grant-1', 'the double-submit CSRF lane is used');
  assert.equal(call.headers.get('x-crx-env'), env);
  assert.deepEqual(claim, {
    periodDate: '2026-11-14',
    streakDay: 4,
    rewards: [{ type: 'currency', key: 'credit', amount: 1100n }],
    replayed: false,
    eventId: EVENT,
    txId: TX,
  });
});

test('claim_returns_replayed_true_as_is_and_accepts_an_empty_reward_list', async () => {
  // Taşınan seri (boş ödül listeli kayıt) aynı gün talepte `replayed: true` ve boş liste döner.
  const { client } = host(() => json(claimBody({ replayed: true, rewards: [], streak_day: 6 })));
  const claim = await client.loginReward.claim();
  assert.equal(claim.replayed, true);
  assert.deepEqual(claim.rewards, []);
  assert.equal(claim.streakDay, 6);
});

test('claim_decoder_is_strict', async () => {
  const bad = [
    claimBody({ unknown: 1 }),
    claimBody({ replayed: 'yes' }),
    claimBody({ event_id: 'not-a-uuid' }),
    claimBody({ streak_day: 0 }),
    claimBody({ streak_day: 1.5 }),
    claimBody({ rewards: [{ type: 'currency', key: 'credit', amount: -5 }] }),
    (() => { const body = claimBody(); delete body.tx_id; return body; })(),
  ];
  for (const body of bad) {
    const { client } = host(() => json(body));
    await assert.rejects(client.loginReward.claim(), isContract, JSON.stringify(body));
  }
});

test('http_errors_surface_as_crx_errors_with_their_status', async () => {
  const { client } = host(() => new Response('', { status: 404 }));
  await assert.rejects(client.loginReward.status(), (error) => error instanceof CrxError && error.kind === ErrorKind.Http && error.status === 404);
  const unauthorized = host(() => new Response('', { status: 401 }));
  await assert.rejects(unauthorized.client.loginReward.claim(), (error) => error instanceof CrxError && error.kind === ErrorKind.Auth);
});

test('the_surface_is_the_same_object_for_every_access', async () => {
  const { client } = host(() => json(statusBody()));
  assert.equal(client.loginReward, client.loginReward);
});
