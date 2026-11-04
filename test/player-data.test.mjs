// CHG-0884 (DESIGN.md §10.34): the player data surface (`player.data.list/get/create/update/delete`) over the cookie session.
// Bodies mirror the Rust wire (`GET/PUT/DELETE /v1/player/data`); versions are decimal strings on the wire and `bigint` in the SDK.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlayerClient } from '../dist/player.js';
import { CrxError, ErrorKind } from '../dist/error.js';
import { PlayerDataConflict, PlayerDataErrorCode, playerDataErrorCode } from '../dist/player-data.js';

const env = '0192f3a0-0000-7000-8000-00000000e001';
const baseUrl = 'https://api.example.test';
const isContract = (error) => error instanceof CrxError && error.kind === ErrorKind.Contract;

function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
}
/** Records every request; `/v1/auth/csrf` issues `grant-N`; the data routes answer through `data`. */
function host(data) {
  const calls = [];
  let grants = 0;
  const fetch = async (url, init) => {
    const u = new URL(String(url));
    const headers = new Headers(init.headers);
    const call = { path: u.pathname, method: init.method, headers, raw: init.body, body: init.body === undefined ? undefined : init.body, credentials: init.credentials };
    calls.push(call);
    if (u.pathname === '/v1/auth/csrf') return json({ token: `grant-${++grants}` });
    return data(call, calls.filter((c) => c.path !== '/v1/auth/csrf').length);
  };
  return { calls, client: createPlayerClient({ baseUrl, environmentId: env, fetch }) };
}
const dataCalls = (calls) => calls.filter((call) => call.path.startsWith('/v1/player/data'));

test('list_decodes_items_with_bigint_versions', async () => {
  const { client, calls } = host(() => json({ items: [{ key: 'save', version: '9007199254740993', size: 120, updatedAt: '2026-11-03T10:00:00.000Z' }] }));
  const items = await client.data.list();
  assert.deepEqual(items, [{ key: 'save', version: 9007199254740993n, size: 120, updatedAt: '2026-11-03T10:00:00.000Z' }]);
  assert.equal(calls[0].path, '/v1/player/data');
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].credentials, 'include');
  assert.equal(calls[0].headers.get('x-crx-env'), env);
});

test('get_returns_plain_json_with_floats_and_big_integers', async () => {
  const raw = '{"key":"save","value":{"stars":3,"ratio":0.5,"huge":9007199254740993,"nested":{"list":[1,2.25,null,true,"x"]}},"version":"4","updatedAt":"2026-11-03T10:00:00.000Z"}';
  const { client } = host(() => new Response(raw, { status: 200, headers: { 'content-type': 'application/json', etag: '"4"' } }));
  const record = await client.data.get('save');
  assert.equal(record.version, 4n);
  assert.equal(record.value.stars, 3);
  assert.equal(record.value.ratio, 0.5);
  assert.equal(record.value.huge, 9007199254740993n, 'outside the safe range stays bigint');
  assert.deepEqual(record.value.nested, { list: [1, 2.25, null, true, 'x'] });
  assert.equal(Object.getPrototypeOf(record.value), Object.prototype, 'plain object, not a null-prototype record');
});

test('create_sends_if_none_match_star_csrf_and_encodes_floats', async () => {
  const { client, calls } = host(() => json({ key: 'save', version: '1', updatedAt: '2026-11-03T10:00:00.000Z' }));
  const written = await client.data.create('save', { ratio: 0.1, count: 3, tiny: 1e-7, name: 'a' });
  assert.deepEqual(written, { key: 'save', version: 1n, updatedAt: '2026-11-03T10:00:00.000Z' });
  const [put] = dataCalls(calls);
  assert.equal(put.method, 'PUT');
  assert.equal(put.path, '/v1/player/data/save');
  assert.equal(put.headers.get('if-none-match'), '*');
  assert.equal(put.headers.get('if-match'), null);
  assert.equal(put.headers.get('x-csrf-token'), 'grant-1');
  assert.equal(put.headers.get('content-type'), 'application/json');
  const sent = JSON.parse(put.raw);
  assert.deepEqual(sent, { value: { ratio: 0.1, count: 3, tiny: 1e-7, name: 'a' } });
  assert.match(put.raw, /"ratio":0\.1[,}]/, 'floats stay decimal tokens on the wire');
});

test('update_sends_if_match_and_accepts_number_or_bigint_versions', async () => {
  const { client, calls } = host(() => json({ key: 'save', version: '3', updatedAt: '2026-11-03T10:00:00.000Z' }));
  assert.equal((await client.data.update('save', { a: 1 }, 2)).version, 3n);
  assert.equal((await client.data.update('save', { a: 1 }, 2n)).version, 3n);
  const puts = dataCalls(calls);
  assert.equal(puts[0].headers.get('if-match'), '"2"');
  assert.equal(puts[1].headers.get('if-match'), '"2"');
  assert.equal(puts[0].headers.get('if-none-match'), null);
});

test('delete_sends_if_match_and_expects_204', async () => {
  const { client, calls } = host(() => new Response(null, { status: 204 }));
  assert.equal(await client.data.delete('save', 5n), undefined);
  const [del] = dataCalls(calls);
  assert.equal(del.method, 'DELETE');
  assert.equal(del.headers.get('if-match'), '"5"');
  assert.equal(del.raw, undefined);
});

test('conflict_409_becomes_player_data_conflict_with_current_version', async () => {
  const { client } = host(() => json({ code: 'version_conflict', message: 'version conflict', currentVersion: '7' }, 409));
  await assert.rejects(client.data.update('save', {}, 3), (error) => {
    assert.ok(error instanceof PlayerDataConflict);
    assert.ok(error instanceof CrxError);
    assert.equal(error.status, 409);
    assert.equal(error.code, 'version_conflict');
    assert.equal(error.currentVersion, 7n);
    assert.equal(playerDataErrorCode(error), PlayerDataErrorCode.VersionConflict);
    return true;
  });
});

test('conflict_with_null_current_version_means_the_key_does_not_exist', async () => {
  const { client } = host(() => json({ code: 'version_conflict', message: 'x', currentVersion: null }, 409));
  await assert.rejects(client.data.delete('save', 1), (error) => error instanceof PlayerDataConflict && error.currentVersion === null);
});

test('other_rejections_stay_typed_crx_errors', async () => {
  for (const [status, code] of [[413, 'value_too_large'], [422, 'too_many_keys'], [422, 'invalid_value'], [429, 'rate_limited'], [404, 'not_found'], [428, 'precondition_required']]) {
    const { client } = host(() => json({ code, message: 'm' }, status));
    await assert.rejects(client.data.get('save'), (error) => {
      assert.ok(error instanceof CrxError && !(error instanceof PlayerDataConflict));
      assert.equal(error.status, status);
      assert.equal(error.code, code);
      return true;
    }, code);
  }
  assert.equal(playerDataErrorCode(new CrxError(ErrorKind.Http, 429, 1, { code: 'rate_limited' })), 'rate_limited');
  assert.equal(playerDataErrorCode(new CrxError(ErrorKind.Http, 400, 1, { code: 'something_new' })), null);
  assert.equal(playerDataErrorCode(new Error('x')), null);
});

test('invalid_input_never_reaches_the_network', async () => {
  const { client, calls } = host(() => json({}));
  const bad = [
    () => client.data.get('Bad'),
    () => client.data.get('-x'),
    () => client.data.get('a'.repeat(65)),
    () => client.data.get(''),
    () => client.data.create('Bad', {}),
    () => client.data.create('ok', { x: undefined }),
    () => client.data.create('ok', { x: Number.NaN }),
    () => client.data.create('ok', { x: Number.POSITIVE_INFINITY }),
    () => client.data.create('ok', { f: () => 1 }),
    () => client.data.update('ok', {}, 0),
    () => client.data.update('ok', {}, -1),
    () => client.data.update('ok', {}, 1.5),
    () => client.data.update('ok', {}, 1n << 63n),
    () => client.data.update('ok', {}, '1'),
    () => client.data.delete('ok', 0n),
  ];
  for (const run of bad) await assert.rejects(run(), isContract);
  const cycle = {};
  cycle.self = cycle;
  await assert.rejects(client.data.create('ok', cycle), isContract);
  assert.equal(calls.length, 0, 'no request, not even a CSRF grant');
});

test('malformed_responses_are_contract_errors', async () => {
  for (const body of [
    { items: 'x' },
    { items: [{ key: 'Bad', version: '1', size: 1, updatedAt: 'x' }] },
    { items: [{ key: 'ok', version: 1, size: 1, updatedAt: 'x' }] },
    { items: [{ key: 'ok', version: '0', size: 1, updatedAt: 'x' }] },
    { items: [{ key: 'ok', version: '1', size: -1, updatedAt: 'x' }] },
  ]) {
    const { client } = host(() => json(body));
    await assert.rejects(client.data.list(), isContract, JSON.stringify(body));
  }
  for (const body of [
    { key: 'ok', value: [], version: '1', updatedAt: 'x' },
    { key: 'ok', value: 1, version: '1', updatedAt: 'x' },
    { key: 'ok', value: {}, version: 'x', updatedAt: 'x' },
    { key: 'ok', value: {}, version: '1' },
  ]) {
    const { client } = host(() => json(body));
    await assert.rejects(client.data.get('ok'), isContract, JSON.stringify(body));
  }
  const { client } = host(() => json({ key: 'ok', version: '1', updatedAt: 'x' }, 201));
  await assert.rejects(client.data.create('ok', {}), isContract, 'only 200 is a success');
});

test('csrf_rejection_retries_once_with_a_fresh_grant', async () => {
  let puts = 0;
  const { client, calls } = host((call) => {
    if (call.method === 'PUT' && ++puts === 1) return json({}, 403);
    return json({ key: 'save', version: '1', updatedAt: '2026-11-03T10:00:00.000Z' });
  });
  assert.equal((await client.data.create('save', {})).version, 1n);
  const sent = dataCalls(calls);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].headers.get('x-csrf-token'), 'grant-1');
  assert.equal(sent[1].headers.get('x-csrf-token'), 'grant-2');
  assert.equal(sent[1].headers.get('if-none-match'), '*', 'the retry keeps the precondition');
});
