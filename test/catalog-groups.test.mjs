// SPEC-0221 T10 (CHG-0801): content group reads on both clients. The golden bodies are the Rust golden file
// (contract/content-group-golden.json, a byte copy of Open Play's Rust golden, drift checked on the Open Play side).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { CrxClient, watchCatalogGroup } from '../dist/index.js';
import { createPlayerClient } from '../dist/player.js';
import { CrxError, ErrorKind } from '../dist/error.js';
import { decodePlayerGroupSnapshot, decodeServerGroupSnapshot, formatScaled } from '../dist/catalog-groups.js';

const golden = JSON.parse(await readFile(new URL('../contract/content-group-golden.json', import.meta.url), 'utf8'));
const env = '0192f3a0-0000-7000-8000-00000000e001';
const baseUrl = 'https://api.example.test';
const KEY = 'crx_server_key_for_tests';
const ETAG = `"${'a'.repeat(64)}"`;
const OTHER_ETAG = `"${'b'.repeat(64)}"`;
const tick = () => new Promise((resolve) => setImmediate(resolve));
const isContract = (error) => error instanceof CrxError && error.kind === ErrorKind.Contract;

function jsonBody(text, etag = ETAG, status = 200) {
  return new Response(text, { status, headers: { 'content-type': 'application/json', ...(etag ? { etag } : {}) } });
}
function recorder(answer) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init, headers: new Headers(init.headers) });
    return answer(String(url), init, calls.length);
  };
  return { calls, fetch };
}
function serverClient(answer) {
  const rec = recorder(answer);
  return { ...rec, client: new CrxClient({ baseUrl, apiKey: KEY, fetch: rec.fetch, maxRetries: 0 }) };
}
function playerClient(answer) {
  const rec = recorder(answer);
  return { ...rec, client: createPlayerClient({ baseUrl, environmentId: env, fetch: rec.fetch }) };
}
/** The golden server body is the audience view; the HTTP layer adds the publication counter `seq`. */
const withSeq = (text, seq) => text.replace(/^\{/, `{"seq":${seq},`);
const seed = golden.snapshots.find((s) => s.name === 'vehicles_seed').expect;
const bodyWith = (fields, entries, extra = {}) => JSON.stringify({ group: { key: 'g', name: 'G' }, fields, entries, ...extra });
const field = (key, kind, extra = {}) => ({ key, kind, label: key, required: false, list_column: false, ...extra });

test('format_scaled_matches_golden_vectors', () => {
  assert.ok(golden.scaled.length >= 10);
  for (const vector of golden.scaled) {
    assert.equal(formatScaled(BigInt(vector.value), vector.scale), vector.text, `${vector.value}/${vector.scale}`);
  }
  for (const scale of [-1, 19, 1.5, Number.NaN]) assert.throws(() => formatScaled(1n, scale), isContract);
  assert.throws(() => formatScaled(1, 0), isContract, 'only bigint values are scaled');
});

test('golden_bodies_decode_to_expected_typed_values', async () => {
  for (const c of golden.snapshots.filter((s) => s.expect.player_body !== null)) {
    const player = playerClient(() => jsonBody(c.expect.player_body));
    const server = serverClient(() => jsonBody(withSeq(c.expect.server_body, 7)));
    const p = await player.client.catalog.groups.get(c.group.key);
    const s = await server.client.catalog.groups.get(c.group.key);
    assert.equal(p.status, 200, c.name);
    assert.equal(s.status, 200, c.name);
    const wireP = JSON.parse(c.expect.player_body);
    const wireS = JSON.parse(c.expect.server_body);
    assert.deepEqual(p.value.group, wireP.group);
    assert.equal(p.value.fields.length, wireP.fields.length, c.name);
    assert.equal(s.value.fields.length, wireS.fields.length, c.name);
    assert.equal(p.value.entries.length, wireP.entries.length);
    assert.equal(s.value.seq, 7);
    assert.equal('seq' in p.value, false, 'player snapshots carry no publication counter');
    for (const f of p.value.fields) {
      assert.equal('visibility' in f, false);
      assert.equal('locked' in f, false);
    }
    for (const f of s.value.fields) assert.ok(f.visibility === 'player' || f.visibility === 'server');
    await player.client.dispose();
  }
  // A body parsed by plain JSON.parse (safe integers as numbers) decodes to the same bigint values.
  const plainParsed = decodePlayerGroupSnapshot(JSON.parse(seed.player_body));
  assert.equal(plainParsed.entries.find((e) => e.key === 'sedan').values.speed.value, 4350n);
  const { client } = playerClient(() => jsonBody(seed.player_body));
  const { value } = await client.catalog.groups.get('vehicles');
  const sedan = value.entries.find((e) => e.key === 'sedan');
  assert.equal(sedan.position, 1);
  assert.deepEqual(sedan.values.speed, { kind: 'integer', value: 4350n });
  assert.deepEqual(sedan.values.cargo, { kind: 'percent', value: 10000n });
  assert.deepEqual(sedan.values.note, { kind: 'text', value: 'Şehir içi' });
  assert.deepEqual(sedan.values.passengers, { kind: 'bool', value: true });
  assert.deepEqual(sedan.values.body, { kind: 'select', value: ['sedan'] });
  assert.deepEqual(sedan.values.contracts, { kind: 'select', value: ['express', 'restaurant'] });
  assert.deepEqual(sedan.values.color, { kind: 'color', value: '#ffb56b' });
  assert.deepEqual(sedan.values.link, { kind: 'reference', value: { group: 'police_units', key: 'patrol' } });
  assert.equal(sedan.values.mesh.kind, 'model');
  assert.equal(sedan.values.mesh.value.version, 3);
  assert.equal(sedan.values.mesh.value.glb.byteSize, 2048);
  assert.equal(sedan.values.pic.kind, 'image');
  assert.equal(sedan.values.pic.value.contentType, 'image/png');
  const speed = value.fields.find((f) => f.key === 'speed');
  assert.deepEqual([speed.kind, speed.min, speed.max, speed.scale, speed.unit, speed.required, speed.listColumn], ['integer', 0n, 10000n, 2, 'm/s', true, true]);
  assert.equal(formatScaled(sedan.values.speed.value, speed.scale), '43.50');
  assert.deepEqual(value.fields.find((f) => f.key === 'link').target, 'police_units');
  assert.equal(value.fields.some((f) => f.key.startsWith('server_')), false, 'the player body has no server-only field');
  assert.equal('server_weight' in sedan.values, false);
  const srv = serverClient(() => jsonBody(withSeq(seed.server_body, 3)));
  const sv = (await srv.client.catalog.groups.get('vehicles')).value;
  const weight = sv.entries.find((e) => e.key === 'sedan').values.server_weight;
  assert.deepEqual(weight, { kind: 'integer', value: 1200n });
  assert.deepEqual(sv.fields.find((f) => f.key === 'server_note').locked, true);
  assert.equal(sv.fields.find((f) => f.key === 'server_weight').visibility, 'server');
  await client.dispose();
});

test('integer_and_percent_values_are_bigint', () => {
  const plain = decodePlayerGroupSnapshot({ group: { key: 'g', name: 'G' }, fields: [field('n', 'integer', { min: 0, max: 10, scale: 0 })], entries: [{ key: 'e', name: 'E', position: 0, values: { n: 7 } }] });
  assert.equal(typeof plain.entries[0].values.n.value, 'bigint');
  assert.equal(plain.entries[0].values.n.value, 7n);
  for (const bad of [4.5, '7', null, true, { x: 1 }]) {
    assert.throws(() => decodePlayerGroupSnapshot({ group: { key: 'g', name: 'G' }, fields: [field('n', 'integer', { min: 0, max: 10, scale: 0 })], entries: [{ key: 'e', name: 'E', position: 0, values: { n: bad } }] }), isContract, String(bad));
  }
});

test('decoder_skips_field_with_unknown_kind_and_its_values', () => {
  const body = {
    group: { key: 'g', name: 'G' },
    fields: [field('speed', 'integer', { min: 0, max: 100, scale: 0 }), field('future', 'hologram', { depth: 3 }), field('name', 'text', { max_chars: 10, multiline: false })],
    entries: [{ key: 'e', name: 'E', position: 0, values: { speed: 5n, future: { anything: [1, 2] }, name: 'x' } }],
  };
  for (const decode of [decodePlayerGroupSnapshot, (b) => decodeServerGroupSnapshot({ ...b, seq: 1, fields: b.fields.map((f) => ({ ...f, visibility: 'player', locked: false })) })]) {
    const decoded = decode(body);
    assert.deepEqual(decoded.fields.map((f) => f.key), ['speed', 'name']);
    assert.deepEqual(Object.keys(decoded.entries[0].values), ['speed', 'name']);
  }
  // A known kind with a wrong value type is a contract violation, not a skip.
  assert.throws(() => decodePlayerGroupSnapshot({ ...body, entries: [{ key: 'e', name: 'E', position: 0, values: { speed: 'fast' } }] }), isContract);
});

test('unknown_visibility_never_decodes_as_player', () => {
  const fields = [
    { ...field('a', 'integer', { min: 0, max: 9, scale: 0 }), visibility: 'player', locked: false },
    { ...field('b', 'integer', { min: 0, max: 9, scale: 0 }), visibility: 'secret', locked: false },
    { ...field('c', 'integer', { min: 0, max: 9, scale: 0 }), locked: false },
    { ...field('d', 'integer', { min: 0, max: 9, scale: 0 }), visibility: 'server', locked: true },
  ];
  const entries = [{ key: 'e', name: 'E', position: 0, values: { a: 1n, b: 2n, c: 3n, d: 4n } }];
  const server = decodeServerGroupSnapshot({ group: { key: 'g', name: 'G' }, fields, entries, seq: 2 });
  assert.deepEqual(server.fields.map((f) => [f.key, f.visibility]), [['a', 'player'], ['d', 'server']]);
  assert.deepEqual(Object.keys(server.entries[0].values), ['a', 'd'], 'values of a field with unknown visibility are dropped');
  // Defence in depth: a server-visibility field in a body read as the player audience is dropped, never exposed as a player field.
  const player = decodePlayerGroupSnapshot({ group: { key: 'g', name: 'G' }, fields, entries });
  assert.equal(player.fields.some((f) => f.key === 'd'), false);
  assert.equal('d' in player.entries[0].values, false);
});

test('player_decoder_rejects_seq_member_as_contract_violation', async () => {
  const base = { group: { key: 'g', name: 'G' }, fields: [], entries: [] };
  assert.throws(() => decodePlayerGroupSnapshot({ ...base, seq: 1 }), isContract);
  assert.deepEqual(decodePlayerGroupSnapshot(base).entries, []);
  assert.throws(() => decodeServerGroupSnapshot(base), isContract, 'a server body must carry seq');
  const { client } = playerClient(() => jsonBody(JSON.stringify({ ...base, seq: 4 })));
  await assert.rejects(() => client.catalog.groups.get('g'), isContract);
  const list = playerClient(() => jsonBody(JSON.stringify({ groups: [{ key: 'g', name: 'G', entry_count: 1, content_sha256: 'c'.repeat(64), seq: 2 }] })));
  await assert.rejects(() => list.client.catalog.groups.list(), isContract);
});

test('conditional_get_sends_if_none_match_and_handles_304', async () => {
  const player = playerClient((url, init, n) => (n === 1 ? jsonBody(seed.player_body) : new Response(null, { status: 304, headers: { etag: ETAG } })));
  const first = await player.client.catalog.groups.get('vehicles');
  assert.equal(first.status, 200);
  assert.equal(first.etag, ETAG);
  assert.equal(player.calls[0].url, `${baseUrl}/v1/catalog/groups/vehicles`);
  assert.equal(player.calls[0].init.credentials, 'include');
  assert.equal(player.calls[0].headers.get('x-crx-env'), env);
  assert.equal(player.calls[0].headers.get('if-none-match'), null);
  const second = await player.client.catalog.groups.get('vehicles', { ifNoneMatch: ETAG });
  assert.deepEqual(second, { status: 304, etag: ETAG });
  assert.equal(player.calls[1].headers.get('if-none-match'), ETAG);
  // The entry endpoint is conditional as well and keys are encoded as one path segment.
  const entry = serverClient(() => jsonBody(withSeq(seed.server_body, 9)));
  const kept = await entry.client.catalog.groups.entry('vehicles', 'a/b', { ifNoneMatch: OTHER_ETAG }).catch(() => null);
  assert.equal(entry.calls[0].url, `${baseUrl}/v1/catalog/groups/vehicles/entries/a%2Fb`);
  assert.equal(kept, null, 'a body with several entries is not a valid entry view');
  const bare = serverClient(() => new Response(null, { status: 304 }));
  assert.deepEqual(await bare.client.catalog.groups.get('vehicles', { ifNoneMatch: OTHER_ETAG }), { status: 304, etag: OTHER_ETAG });
  await assert.rejects(() => bare.client.catalog.groups.get('vehicles', { ifNoneMatch: 'not-quoted' }), isContract);
  assert.equal(bare.calls.length, 1, 'a malformed validator never reaches the network');
  // Unknown group is an HTTP 404 CrxError; a bad group key never reaches the network.
  const missing = serverClient(() => new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } }));
  await assert.rejects(() => missing.client.catalog.groups.get('nope'), (e) => e instanceof CrxError && e.kind === ErrorKind.Http && e.status === 404);
  assert.throws(() => missing.client.catalog.groups.get('..'), isContract);
  assert.equal(missing.calls.length, 1);
});

test('entry endpoint decodes a single-entry body into an entry view', async () => {
  const body = bodyWith([field('n', 'integer', { min: 0, max: 99, scale: 1 })], [{ key: 'van', name: 'Van', position: 1, values: { n: 40 } }]);
  const { client, calls } = playerClient(() => jsonBody(body));
  const result = await client.catalog.groups.entry('vehicles', 'van');
  assert.equal(calls[0].url, `${baseUrl}/v1/catalog/groups/vehicles/entries/van`);
  assert.equal(result.value.entry.key, 'van');
  assert.equal(result.value.fields.length, 1);
  assert.equal(result.value.group.key, 'g');
  const none = playerClient(() => jsonBody(bodyWith([], [])));
  await assert.rejects(() => none.client.catalog.groups.entry('g', 'x'), isContract);
});

test('list decodes group summaries per audience', async () => {
  const sha = 'c'.repeat(64);
  const player = playerClient(() => jsonBody(JSON.stringify({ groups: [{ key: 'vehicles', name: 'Araçlar', entry_count: 4, content_sha256: sha }] })));
  assert.deepEqual(await player.client.catalog.groups.list(), [{ key: 'vehicles', name: 'Araçlar', entryCount: 4, contentSha256: sha }]);
  const server = serverClient(() => jsonBody(JSON.stringify({ groups: [{ key: 'vehicles', name: 'Araçlar', entry_count: 4, content_sha256: sha, seq: 3 }] }), null));
  assert.deepEqual(await server.client.catalog.groups.list(), [{ key: 'vehicles', name: 'Araçlar', entryCount: 4, contentSha256: sha, seq: 3 }]);
  assert.equal(server.calls[0].url, `${baseUrl}/v1/catalog/groups`);
  const bad = serverClient(() => jsonBody(JSON.stringify({ groups: [{ key: 'v', name: 'V', entry_count: 1, content_sha256: 'short', seq: 3 }] }), null));
  await assert.rejects(() => bad.client.catalog.groups.list(), isContract);
});

test('watch_polls_no_faster_than_15s_and_pauses_when_hidden', async (t) => {
  const get = async () => ({ status: 304, etag: ETAG });
  const signal = new AbortController().signal;
  for (const intervalMs of [0, 1000, 14_999]) {
    assert.throws(() => watchCatalogGroup(get, { intervalMs, onChange() {}, signal }), (error) => error instanceof CrxError && error.kind === ErrorKind.Configuration);
  }
  assert.throws(() => watchCatalogGroup(get, { onChange() {} }), (error) => error instanceof CrxError && error.kind === ErrorKind.Configuration);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const listeners = new Set();
  globalThis.document = {
    visibilityState: 'hidden',
    addEventListener: (name, fn) => { if (name === 'visibilitychange') listeners.add(fn); },
    removeEventListener: (name, fn) => { listeners.delete(fn); },
  };
  try {
    const controller = new AbortController();
    const seen = [];
    let calls = 0;
    const done = watchCatalogGroup(async () => { calls += 1; return { status: 200, etag: calls === 1 ? ETAG : OTHER_ETAG, value: `v${calls}` }; },
      { intervalMs: 15_000, onChange: (value) => seen.push(value), signal: controller.signal });
    await tick();
    assert.equal(calls, 0, 'nothing is read while the tab is hidden');
    globalThis.document.visibilityState = 'visible';
    for (const fn of [...listeners]) fn();
    await tick();
    assert.equal(calls, 1);
    t.mock.timers.tick(14_999); await tick();
    assert.equal(calls, 1, 'no poll before 15 seconds');
    t.mock.timers.tick(1); await tick();
    assert.equal(calls, 2);
    assert.deepEqual(seen, ['v1', 'v2']);
    globalThis.document.visibilityState = 'hidden';
    t.mock.timers.tick(15_000); await tick();
    assert.equal(calls, 2, 'polling stops when the tab becomes hidden');
    controller.abort();
    await done;
  } finally {
    delete globalThis.document;
  }
});
