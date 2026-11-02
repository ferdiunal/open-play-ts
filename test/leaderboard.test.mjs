// SPEC-0225 T14: PlayerClient.leaderboard (GET /v1/player/leaderboards/{key}).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlayerClient } from '../dist/player.js';
import { CrxError, ErrorKind } from '../dist/error.js';

const env = '0192f3a0-0000-7000-8000-00000000e001';
const baseUrl = 'https://api.example.test';
const KEY = 'my-game.daily-earnings';
const PLAYER = '0192f3a0-0000-7000-8000-0000000000a1';
const OTHER = '0192f3a0-0000-7000-8000-0000000000a2';

const info = {
  key: KEY, name: 'Günlük kazanç', order: 'desc', season: 'daily', seasonKey: '2026-11-02',
  seasonEndsAtMs: 1_793_664_000_000, unit: 'money', unitSuffix: '$',
};
const row = (rank, playerId, score, extra = {}) => ({ rank, playerId, displayName: `Oyuncu ${rank}`, score, achievedAtMs: 1_793_577_700_000, ...extra });
const body = (overrides = {}) => JSON.stringify({
  leaderboard: info,
  entries: [row('1', PLAYER, '9007199254740993'), row('2', OTHER, '120050')],
  me: row('2', OTHER, '120050'),
  ...overrides,
});
const ok = (text) => new Response(text, { status: 200, headers: { 'content-type': 'application/json' } });
const failure = (status) => new Response(JSON.stringify({ code: 'x', message: 'x' }), { status, headers: { 'content-type': 'application/json' } });

function harness(answer) {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url: String(url), init, headers: new Headers(init.headers) }); return answer(String(url), init, calls.length); };
  return { calls, client: createPlayerClient({ baseUrl, environmentId: env, fetch }) };
}
const kind = (expected) => (error) => error instanceof CrxError && error.kind === expected;

test('leaderboard: yol, ortam başlığı, çerez kipi ve anahtar kaçışı', async () => {
  const { client, calls } = harness(() => ok(body()));
  await client.leaderboard(KEY);
  await client.leaderboard('a b/c?d', { limit: 10 });
  assert.equal(calls[0].url, `${baseUrl}/v1/player/leaderboards/my-game.daily-earnings`);
  assert.equal(calls[1].url, `${baseUrl}/v1/player/leaderboards/a%20b%2Fc%3Fd?limit=10`);
  for (const call of calls) {
    assert.equal(call.init.method, 'GET');
    assert.equal(call.headers.get('x-crx-env'), env);
    assert.equal(call.init.credentials, 'include', 'oyuncu okumaları çerez oturumuyla gider');
    assert.equal(call.init.body, undefined);
  }
  await client.dispose();
});

test('leaderboard: limit 0, 51 ve tamsayı olmayan değer istek göndermeden reddedilir', async () => {
  const { client, calls } = harness(() => ok(body()));
  for (const limit of [0, 51, 1.5, -1, Number.NaN, '10']) {
    await assert.rejects(() => client.leaderboard(KEY, { limit }), kind(ErrorKind.Contract), String(limit));
  }
  await assert.rejects(() => client.leaderboard('', {}), kind(ErrorKind.Contract));
  await assert.rejects(() => client.leaderboard('bad\nkey', {}), kind(ErrorKind.Contract));
  assert.equal(calls.length, 0);
  await client.leaderboard(KEY, { limit: 1 });
  await client.leaderboard(KEY, { limit: 50 });
  assert.equal(calls.length, 2);
  await client.dispose();
});

test('leaderboard: 2^53+1 puan bigint olarak kayıpsız gelir; rank bigint; sayılar ms olarak güvenli tamsayıdır', async () => {
  const { client } = harness(() => ok(body()));
  const view = await client.leaderboard(KEY);
  assert.equal(view.entries[0].score, 9007199254740993n);
  assert.equal(typeof view.entries[0].score, 'bigint');
  assert.equal(view.entries[0].rank, 1n);
  assert.equal(view.entries[1].score, 120050n);
  assert.equal(view.me.rank, 2n);
  assert.equal(view.me.playerId, OTHER);
  assert.equal(view.leaderboard.seasonEndsAtMs, 1_793_664_000_000);
  assert.equal(view.leaderboard.unit, 'money');
  assert.equal(view.leaderboard.unitSuffix, '$');
  assert.equal(view.entries[0].achievedAtMs, 1_793_577_700_000);
  await client.dispose();
});

test('leaderboard: me null, bitmeyen tablo ve birim eki null kabul edilir', async () => {
  const text = body({ me: null, leaderboard: { ...info, season: 'none', seasonEndsAtMs: null, unitSuffix: null, unit: 'points' } });
  const { client } = harness(() => ok(text));
  const view = await client.leaderboard(KEY);
  assert.equal(view.me, null);
  assert.equal(view.leaderboard.seasonEndsAtMs, null);
  assert.equal(view.leaderboard.unitSuffix, null);
  await client.dispose();
});

test('leaderboard: bilinmeyen ek alan yok sayılır, eksik zorunlu alan Contract hatasıdır', async () => {
  const tolerant = body({ future: 1, leaderboard: { ...info, futureField: 'x' }, entries: [row('1', PLAYER, '5', { badge: 'gold' })], me: null });
  const { client } = harness(() => ok(tolerant));
  const view = await client.leaderboard(KEY);
  assert.equal(view.entries.length, 1);
  assert.equal('badge' in view.entries[0], false, 'çözülen satır yalnız bilinen alanları taşır');
  await client.dispose();
  const bad = (text) => harness(() => ok(text)).client.leaderboard(KEY);
  const missingEntries = JSON.stringify({ leaderboard: info, me: null });
  await assert.rejects(() => bad(missingEntries), kind(ErrorKind.Contract));
  const { displayName: _omit, ...withoutName } = row('1', PLAYER, '5');
  await assert.rejects(() => bad(body({ entries: [withoutName] })), kind(ErrorKind.Contract));
  await assert.rejects(() => bad(body({ entries: [row('1', PLAYER, 5)] })), kind(ErrorKind.Contract), 'puan sayı değil metin olmalı');
  await assert.rejects(() => bad(body({ entries: [row('1x', PLAYER, '5')] })), kind(ErrorKind.Contract));
  await assert.rejects(() => bad(body({ entries: [row('1', 'not-a-uuid', '5')] })), kind(ErrorKind.Contract));
  await assert.rejects(() => bad(body({ leaderboard: { ...info, unit: 'bananas' } })), kind(ErrorKind.Contract));
  await assert.rejects(() => bad('{ bozuk'), kind(ErrorKind.Contract));
});

test('leaderboard: hata türleri 401 auth, 404 http, ağ network, iptal cancelled', async () => {
  const unauthorized = harness(() => failure(401));
  await assert.rejects(() => unauthorized.client.leaderboard(KEY), kind(ErrorKind.Auth));
  const missing = harness(() => failure(404));
  await assert.rejects(() => missing.client.leaderboard(KEY), (error) => error instanceof CrxError && error.kind === ErrorKind.Http && error.status === 404);
  const network = harness(() => { throw new TypeError('fetch failed'); });
  await assert.rejects(() => network.client.leaderboard(KEY), kind(ErrorKind.Network));
  const controller = new AbortController();
  controller.abort();
  const cancelled = harness(() => ok(body()));
  await assert.rejects(() => cancelled.client.leaderboard(KEY, { signal: controller.signal }), kind(ErrorKind.Cancelled));
  assert.equal(cancelled.calls.length, 0, 'iptal edilmiş sinyalle istek gönderilmez');
  const notJson = harness(() => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }));
  await assert.rejects(() => notJson.client.leaderboard(KEY), kind(ErrorKind.Contract));
  for (const { client } of [unauthorized, missing, network, cancelled, notJson]) await client.dispose();
});
