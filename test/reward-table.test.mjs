// SPEC-0222 T3.4 (CHG-0802 T20): server reward table surface on CrxClient (createRewardTable / getRewardTable / grantRewardTable).
// Bodies mirror the Rust wire (`RewardTableResponse`, `RewardGrantResponse`); amounts stay `bigint`; the grant result never carries a draw seed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { CrxClient } from '../dist/index.js';
import { CrxError, ErrorKind } from '../dist/error.js';

const baseUrl = 'https://api.example.test';
const KEY = 'crx_server_key_for_tests';
const PLAYER = '00000000-0000-4000-8000-000000000021';
const OPERATOR = '00000000-0000-4000-8000-000000000077';
const isContract = (error) => error instanceof CrxError && error.kind === ErrorKind.Contract;

const tableBody = {
  id: '00000000-0000-4000-8000-000000000009',
  version: 4,
  key: 'sandik',
  name: 'Sandık',
  rolls: 2,
  entries: [
    { chance_bp: 9000, drop: { type: 'currency', key: 'altin', min: 10, max: 9007199254740992 } },
    { chance_bp: 1000, drop: { type: 'nothing' } },
  ],
  guaranteed: [{ type: 'item', key: 'kilic', min: 1, max: 1 }],
  created_at_ms: 1234,
};
const grantBody = {
  grant_id: '00000000-0000-4000-8000-000000000031',
  tx_id: '00000000-0000-4000-8000-000000000032',
  event_id: '00000000-0000-4000-8000-000000000033',
  table_key: 'sandik',
  table_version: 4,
  rewards: [{ drop: 'currency', key: 'altin', quantity: 15 }, { drop: 'item', key: 'kilic', quantity: 1 }],
  replayed: false,
};
const json = (value, status = 200) => new Response(typeof value === 'string' ? value : JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

function serverClient(answer, options = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    const call = { url: String(url), method: init.method, headers: new Headers(init.headers), body: init.body === undefined ? undefined : init.body, credentials: init.credentials };
    calls.push(call);
    return answer(call, calls.length);
  };
  return { calls, client: new CrxClient({ baseUrl, apiKey: KEY, fetch, maxRetries: 0, ...options }) };
}

test('createRewardTable posts the snake_case draft with the server key and decodes the 201 record', async () => {
  const { client, calls } = serverClient(() => json(JSON.stringify(tableBody).replace('9007199254740992', '9007199254740993'), 201));
  const table = await client.createRewardTable({
    key: 'sandik',
    name: 'Sandık',
    rolls: 2,
    entries: [
      { chanceBp: 9000, drop: { type: 'currency', key: 'altin', min: 10, max: 20 } },
      { chanceBp: 1000, drop: { type: 'nothing' } },
    ],
    guaranteed: [{ type: 'item', key: 'kilic', min: 1, max: 1 }],
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `${baseUrl}/v1/reward-tables`);
  assert.equal(calls[0].headers.get('authorization'), `Bearer ${KEY}`);
  assert.equal(calls[0].credentials, 'omit');
  assert.equal(calls[0].headers.get('idempotency-key'), null);
  const sent = JSON.parse(calls[0].body);
  assert.deepEqual(sent.entries[0], { chance_bp: 9000, drop: { type: 'currency', key: 'altin', min: 10, max: 20 } });
  assert.deepEqual(sent.entries[1], { chance_bp: 1000, drop: { type: 'nothing' } });
  assert.deepEqual(sent.guaranteed, [{ type: 'item', key: 'kilic', min: 1, max: 1 }]);
  assert.equal(table.version, 4);
  assert.equal(table.createdAtMs, 1234n);
  assert.equal(table.entries[0].drop.max, 9007199254740993n, 'wide amounts stay exact bigint');
  assert.deepEqual(table.entries[1].drop, { type: 'nothing' });
});

test('getRewardTable reads the current version and encodes the key segment', async () => {
  const { client, calls } = serverClient(() => json(tableBody));
  const table = await client.getRewardTable('sandık/özel');
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, `${baseUrl}/v1/reward-tables/${encodeURIComponent('sandık/özel')}`);
  assert.equal(table.key, 'sandik');
  assert.equal(table.rolls, 2);
});

test('sdk_grant_sends_idempotency_key_and_decodes_rewards', async () => {
  const { client, calls } = serverClient(() => json(grantBody));
  const grant = await client.grantRewardTable('sandik', { playerId: PLAYER, source: { type: 'manual', operatorId: OPERATOR }, idempotencyKey: 'k-1' });
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `${baseUrl}/v1/reward-tables/sandik/grant`);
  assert.equal(calls[0].headers.get('idempotency-key'), 'k-1');
  assert.deepEqual(JSON.parse(calls[0].body), { player_id: PLAYER, source: { type: 'manual', operator_id: OPERATOR } });
  assert.deepEqual(grant.rewards, [{ drop: 'currency', key: 'altin', quantity: 15n }, { drop: 'item', key: 'kilic', quantity: 1n }]);
  assert.equal(grant.replayed, false);
  assert.equal(grant.tableVersion, 4);
  assert.equal(grant.grantId, grantBody.grant_id);
  // no seed anywhere on the decoded value
  assert.ok(!JSON.stringify(grant, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)).toLowerCase().includes('seed'));
});

test('grant without a key generates one idempotency key per call and reuses it on retry', async () => {
  const { client, calls } = serverClient((_call, n) => (n === 1 ? json({}, 503) : json(grantBody)), { maxRetries: 2 });
  await client.grantRewardTable('sandik', { playerId: PLAYER, source: { type: 'quest', questKey: 'ilk_gorev' } });
  assert.equal(calls.length, 2);
  const first = calls[0].headers.get('idempotency-key');
  assert.ok(first && first.length >= 8);
  assert.equal(calls[1].headers.get('idempotency-key'), first);
  // a different call gets a different key
  await client.grantRewardTable('sandik', { playerId: PLAYER, source: { type: 'quest', questKey: 'ilk_gorev' } });
  assert.notEqual(calls[2].headers.get('idempotency-key'), first);
});

test('create is never retried (no idempotency key) but read retries', async () => {
  const create = serverClient(() => json({}, 503), { maxRetries: 3 });
  await assert.rejects(() => create.client.createRewardTable({ key: 'a', name: 'A', rolls: 1, entries: [] }), (e) => e instanceof CrxError && e.status === 503);
  assert.equal(create.calls.length, 1);
  const read = serverClient((_c, n) => (n < 3 ? json({}, 503) : json(tableBody)), { maxRetries: 3 });
  await read.client.getRewardTable('sandik');
  assert.equal(read.calls.length, 3);
});

test('every grant source variant encodes to the snake_case wire', async () => {
  const cases = [
    [{ type: 'content_entry', group: 'yaratiklar', entry: 'kurt' }, { type: 'content_entry', group: 'yaratiklar', entry: 'kurt' }],
    [{ type: 'tournament', tournamentId: OPERATOR, placement: 3 }, { type: 'tournament', tournament_id: OPERATOR, placement: 3 }],
    [{ type: 'leaderboard_season', leaderboardKey: 'lig', season: '2026-11' }, { type: 'leaderboard_season', leaderboard_key: 'lig', season: '2026-11' }],
    [{ type: 'npc_reward', npcKey: 'demirci' }, { type: 'npc_reward', npc_key: 'demirci' }],
    [{ type: 'rule', ruleKey: 'seviye', eventId: OPERATOR }, { type: 'rule', rule_key: 'seviye', event_id: OPERATOR }],
  ];
  for (const [source, wire] of cases) {
    const { client, calls } = serverClient(() => json(grantBody));
    await client.grantRewardTable('sandik', { playerId: PLAYER, source, idempotencyKey: 'k' });
    assert.deepEqual(JSON.parse(calls[0].body).source, wire);
  }
});

test('invalid input is rejected before any network call', async () => {
  const { client, calls } = serverClient(() => json(grantBody));
  const source = { type: 'manual', operatorId: OPERATOR };
  const bad = [
    () => client.grantRewardTable('sandik', { playerId: 'not-a-uuid', source }),
    () => client.grantRewardTable('', { playerId: PLAYER, source }),
    () => client.grantRewardTable('sandik', { playerId: PLAYER, source: { type: 'kule' } }),
    () => client.grantRewardTable('sandik', { playerId: PLAYER, source, idempotencyKey: 'bad key with space' }),
    () => client.grantRewardTable('sandik', { playerId: PLAYER, source, idempotencyKey: 'x'.repeat(201) }),
    () => client.createRewardTable({ key: 'a', name: 'A', rolls: 11, entries: [] }),
    () => client.createRewardTable({ key: 'a', name: 'A', rolls: 1, entries: [{ chanceBp: 10001, drop: { type: 'nothing' } }] }),
    () => client.createRewardTable({ key: 'a', name: 'A', rolls: 1, entries: [{ chanceBp: 100, drop: { type: 'currency', key: 'x', min: 0, max: 1 } }] }),
    () => client.createRewardTable({ key: 'a', name: 'A', rolls: 1, entries: [{ chanceBp: 1.5, drop: { type: 'nothing' } }] }),
  ];
  for (const run of bad) await assert.rejects(run, isContract);
  assert.equal(calls.length, 0);
});

test('malformed or unknown responses are contract errors (strict decoding)', async () => {
  for (const body of [
    { ...grantBody, rewards: [{ drop: 'cash', key: 'altin', quantity: 1 }] },
    { ...grantBody, rewards: [{ drop: 'currency', key: 'altin', quantity: 1.5 }] },
    { ...grantBody, replayed: 'no' },
    { ...grantBody, tx_id: 'nope' },
  ]) {
    const { client } = serverClient(() => json(body));
    await assert.rejects(() => client.grantRewardTable('sandik', { playerId: PLAYER, source: { type: 'manual', operatorId: OPERATOR }, idempotencyKey: 'k' }), isContract);
  }
  const { client } = serverClient(() => json({ ...tableBody, entries: [{ chance_bp: 100, drop: { type: 'kule' } }] }));
  await assert.rejects(() => client.getRewardTable('sandik'), isContract);
});

test('HTTP rejections surface as CrxError with the status', async () => {
  for (const status of [403, 404, 422]) {
    const { client } = serverClient(() => new Response('unprocessable: envanter dolu', { status, headers: { 'content-type': 'text/plain' } }));
    await assert.rejects(() => client.grantRewardTable('sandik', { playerId: PLAYER, source: { type: 'manual', operatorId: OPERATOR }, idempotencyKey: 'k' }), (e) => e instanceof CrxError && e.kind === ErrorKind.Http && e.status === status);
  }
});

// The Open Play copy also checks its `src/generated/pin.json` outside-slice list here; this package keeps its own pin and does
// not ship that check (SPEC-0377).
test('the published SDK types carry no draw seed', async () => {
  const declarations = await readFile(new URL('../dist/rewards.d.ts', import.meta.url), 'utf8');
  assert.ok(!/seed/i.test(declarations), 'rewards.d.ts must not mention a seed');
});
