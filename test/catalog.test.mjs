// SPEC-0197 S3b (CHG-0787 T22): catalog reads on both clients. The golden bodies are the Rust golden file
// (contract/catalog-golden.json, a byte copy of Open Play's Rust golden, drift checked on the Open Play side).
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { CrxClient, watchCatalogEntry } from '../dist/index.js';
import { createPlayerClient } from '../dist/player.js';
import { CrxError, ErrorKind } from '../dist/error.js';

const golden = JSON.parse(await readFile(new URL('../contract/catalog-golden.json', import.meta.url), 'utf8'));
const env = '0192f3a0-0000-7000-8000-00000000e001';
const baseUrl = 'https://api.example.test';
const KEY = 'crx_server_key_for_tests';
const ETAG = `"${'a'.repeat(64)}"`;
const OTHER_ETAG = `"${'b'.repeat(64)}"`;
const tick = () => new Promise((resolve) => setImmediate(resolve));

function jsonBody(text, etag = ETAG, status = 200) {
  return new Response(text, { status, headers: { 'content-type': 'application/json', ...(etag ? { etag } : {}) } });
}

/** Records every request; `answer(url, init)` returns the Response. */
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
const collectionOf = (catalog, kind) => (kind === 'character' ? catalog.characters : catalog.items);

test('golden player bodies decode to the typed shapes and the player type has no server-only fields', async () => {
  for (const c of golden.cases) {
    const { client, calls } = playerClient(() => jsonBody(c.player.body, c.player.etag));
    const result = await collectionOf(client.catalog, c.definition.kind).get(c.definition.key);
    assert.equal(result.status, 200, c.name);
    assert.equal(result.etag, c.player.etag, c.name);
    const wire = JSON.parse(c.player.body);
    const entry = result.value;
    assert.equal(entry.key, c.definition.key);
    assert.equal(entry.kind, c.definition.kind);
    assert.equal(entry.name, c.definition.name);
    assert.equal(entry.definitionVersion, c.definition.definition_version);
    assert.equal(entry.contentSha256, wire.content_sha256);
    assert.equal(entry.data.length, wire.data.length, c.name);
    assert.equal('contentRevision' in entry, false, 'player entries carry no content revision');
    for (const [index, row] of entry.data.entries()) {
      assert.equal('visibility' in row, false, 'player rows carry no visibility');
      assert.equal(row.key, wire.data[index].key);
      assert.equal(row.kind, wire.data[index].kind);
      if (row.kind === 'int') assert.equal(row.value, BigInt(wire.data[index].value));
      else assert.equal(row.value, wire.data[index].value);
    }
    if (wire.model === null) assert.equal(entry.model, null);
    else {
      assert.equal(entry.model.id, wire.model.id);
      assert.equal(entry.model.version, wire.model.version);
      assert.equal(entry.model.glb.sha256, wire.model.glb.sha256);
      assert.equal(entry.model.glb.byteSize, wire.model.glb.byte_size);
      assert.equal(entry.model.facts.clips.length, wire.model.facts.clips.length);
      assert.equal(client.catalog.modelUrl(entry.model), baseUrl + wire.model.glb.url);
    }
    assert.equal(calls[0].init.credentials, 'include', 'player reads use the cookie session');
    assert.equal(calls[0].headers.get('x-crx-env'), env);
    await client.dispose();
  }
});

test('golden server bodies keep visibility per row and the content revision', async () => {
  for (const c of golden.cases) {
    const { client, calls } = serverClient(() => jsonBody(c.server.body, c.server.etag));
    const result = await collectionOf(client.catalog, c.definition.kind).get(c.definition.key);
    const wire = JSON.parse(c.server.body);
    assert.equal(result.status, 200, c.name);
    assert.equal(result.value.contentRevision, wire.content_revision, c.name);
    assert.deepEqual(result.value.data.map((row) => row.visibility), wire.data.map((row) => row.visibility), c.name);
    assert.equal(calls[0].headers.get('authorization'), `Bearer ${KEY}`);
    assert.equal(calls[0].init.credentials, 'omit');
  }
});

test('unknown fields are ignored and rows with an unknown kind are skipped', async () => {
  const body = JSON.stringify({
    key: 'k', kind: 'item', name: 'K', definition_version: 1, content_sha256: 'c'.repeat(64), model: null, future_field: { x: 1 },
    data: [
      { key: 'a', kind: 'int', value: 5 },
      { key: 'v', kind: 'vec3', value: [1, 2, 3] },
      { key: 'b', kind: 'bool', value: true },
    ],
  });
  const { client } = playerClient(() => jsonBody(body));
  const result = await client.catalog.items.get('k');
  assert.deepEqual(result.value.data.map((row) => row.key), ['a', 'b']);
  await client.dispose();
});

test('server rows with an unknown visibility are skipped and never treated as player rows', async () => {
  const body = JSON.stringify({
    key: 'k', kind: 'item', name: 'K', definition_version: 1, content_sha256: 'c'.repeat(64), content_revision: 2, model: null,
    data: [
      { key: 'a', kind: 'int', value: 5, visibility: 'player' },
      { key: 'x', kind: 'int', value: 6, visibility: 'staff' },
      { key: 'y', kind: 'int', value: 7 },
      { key: 's', kind: 'text', value: 'hidden', visibility: 'server' },
    ],
  });
  const { client } = serverClient(() => jsonBody(body));
  const result = await client.catalog.items.get('k');
  assert.deepEqual(result.value.data.map((row) => [row.key, row.visibility]), [['a', 'player'], ['s', 'server']]);
});

test('a known kind with a wrong value type is a contract error', async () => {
  const body = JSON.stringify({
    key: 'k', kind: 'item', name: null, definition_version: 1, content_sha256: 'c'.repeat(64), model: null,
    data: [{ key: 'a', kind: 'int', value: 'five' }],
  });
  const { client } = playerClient(() => jsonBody(body));
  await assert.rejects(() => client.catalog.items.get('k'), (error) => error instanceof CrxError && error.kind === ErrorKind.Contract);
  await client.dispose();
});

test('304 returns status 304 without parsing a body, and both clients send If-None-Match', async () => {
  // The 304 carries no content type and no body: parsing it would throw.
  const answer = () => new Response(null, { status: 304, headers: { etag: ETAG } });
  const player = playerClient(answer);
  const hit = await player.client.catalog.items.get('kilic', { ifNoneMatch: ETAG });
  assert.deepEqual(hit, { status: 304, etag: ETAG });
  assert.equal(player.calls[0].headers.get('if-none-match'), ETAG);
  await player.client.dispose();

  const server = serverClient(answer);
  const listed = await server.client.catalog.characters.list({ ifNoneMatch: ETAG, limit: 10 });
  assert.deepEqual(listed, { status: 304, etag: ETAG });
  assert.equal(server.calls[0].headers.get('if-none-match'), ETAG);
  assert.equal(server.calls[0].url, `${baseUrl}/v1/catalog/characters?limit=10`);

  // A 304 without an ETag header keeps the validator that was sent.
  const bare = serverClient(() => new Response(null, { status: 304 }));
  assert.deepEqual(await bare.client.catalog.items.get('k', { ifNoneMatch: OTHER_ETAG }), { status: 304, etag: OTHER_ETAG });
});

test('a malformed If-None-Match is refused before any request', async () => {
  const server = serverClient(() => jsonBody('{}'));
  await assert.rejects(() => server.client.catalog.items.get('k', { ifNoneMatch: 'not-quoted' }), (error) => error instanceof CrxError && error.kind === ErrorKind.Contract);
  assert.equal(server.calls.length, 0);
});

test('list decodes a page, encodes the query and rejects out-of-range limits', async () => {
  const body = JSON.stringify({
    items: [
      { key: 'a', kind: 'item', name: 'A', definition_version: 1, content_sha256: 'c'.repeat(64), content_revision: 0, model: null, data: [] },
      { key: 'z', kind: 'weird', name: 'Z', definition_version: 1, content_sha256: 'c'.repeat(64), content_revision: 0, model: null, data: [] },
    ],
    next_cursor: 'a b',
  });
  const ok = serverClient(() => jsonBody(body));
  const result = await ok.client.catalog.items.list({ cursor: 'prev cursor', limit: 100 });
  assert.equal(result.status, 200);
  assert.deepEqual(result.value.items.map((item) => item.key), ['a'], 'an entry of an unknown kind is skipped');
  assert.equal(result.value.nextCursor, 'a b');
  assert.equal(ok.calls[0].url, `${baseUrl}/v1/catalog/items?cursor=prev%20cursor&limit=100`);
  for (const limit of [0, 101, 1.5]) {
    assert.throws(() => ok.client.catalog.items.list({ limit }), (error) => error instanceof CrxError && error.kind === ErrorKind.Contract);
  }
  assert.equal(ok.calls.length, 1, 'invalid limits never reach the network');
  // get encodes the key as one path segment
  await ok.client.catalog.items.get('a/b?c').catch(() => undefined);
  assert.equal(ok.calls.at(-1).url, `${baseUrl}/v1/catalog/items/a%2Fb%3Fc`);
});

test('HTTP errors surface as CrxError with the status (404 for an unknown key)', async () => {
  const { client } = serverClient(() => new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } }));
  await assert.rejects(() => client.catalog.items.get('missing'), (error) => error instanceof CrxError && error.kind === ErrorKind.Http && error.status === 404);
});

test('modelUrl refuses a url that is not a model file path', () => {
  const { client } = serverClient(() => jsonBody('{}'));
  assert.throws(() => client.catalog.modelUrl({ id: env, version: 1, glb: { url: 'https://evil.example/x', sha256: 'a'.repeat(64), byteSize: 1 }, facts: { triangles: 0, bones: 0, clips: [], boundsMm: null } }),
    (error) => error instanceof CrxError && error.kind === ErrorKind.Contract);
});

test('watchCatalogEntry refuses an interval below 15 seconds and a missing signal', () => {
  const get = async () => ({ status: 304, etag: ETAG });
  const signal = new AbortController().signal;
  for (const intervalMs of [0, 1000, 14_999]) {
    assert.throws(() => watchCatalogEntry(get, { intervalMs, onChange() {}, signal }), (error) => error instanceof CrxError && error.kind === ErrorKind.Configuration);
  }
  assert.throws(() => watchCatalogEntry(get, { onChange() {} }), (error) => error instanceof CrxError && error.kind === ErrorKind.Configuration);
});

test('watchCatalogEntry reports the first read and each change, sends If-None-Match, and stops on abort', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  const seen = [];
  const asked = [];
  let step = 0;
  const get = async (options) => {
    asked.push(options.ifNoneMatch ?? null);
    step += 1;
    if (step === 1) return { status: 200, etag: ETAG, value: 'v1' };
    if (step === 2) return { status: 304, etag: ETAG };
    return { status: 200, etag: OTHER_ETAG, value: 'v2' };
  };
  const done = watchCatalogEntry(get, { onChange: (value, etag) => seen.push([value, etag]), signal: controller.signal });
  await tick();
  assert.deepEqual(seen, [['v1', ETAG]]);
  t.mock.timers.tick(60_000); await tick();
  assert.deepEqual(seen, [['v1', ETAG]], '304 reports nothing');
  t.mock.timers.tick(60_000); await tick();
  assert.deepEqual(seen, [['v1', ETAG], ['v2', OTHER_ETAG]]);
  assert.deepEqual(asked, [null, ETAG, ETAG]);
  controller.abort();
  await done;
  t.mock.timers.tick(120_000); await tick();
  assert.equal(asked.length, 3, 'no read after abort');
});

test('watchCatalogEntry keeps polling after an error and reports it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  const errors = [];
  let calls = 0;
  const done = watchCatalogEntry(async () => { calls += 1; if (calls === 1) throw new Error('boom'); return { status: 304, etag: ETAG }; },
    { intervalMs: 15_000, onChange() {}, onError: (error) => errors.push(error), signal: controller.signal });
  await tick();
  assert.equal(errors.length, 1);
  t.mock.timers.tick(15_000); await tick();
  assert.equal(calls, 2);
  controller.abort(); await done;
});

test('watchCatalogEntry pauses while the tab is hidden and resumes when it becomes visible', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const listeners = new Set();
  const fakeDocument = {
    visibilityState: 'hidden',
    addEventListener: (name, fn) => { if (name === 'visibilitychange') listeners.add(fn); },
    removeEventListener: (name, fn) => { listeners.delete(fn); },
  };
  globalThis.document = fakeDocument;
  try {
    const controller = new AbortController();
    let calls = 0;
    const done = watchCatalogEntry(async () => { calls += 1; return { status: 304, etag: ETAG }; }, { intervalMs: 15_000, onChange() {}, signal: controller.signal });
    await tick();
    t.mock.timers.tick(120_000); await tick();
    assert.equal(calls, 0, 'no read while hidden');
    fakeDocument.visibilityState = 'visible';
    for (const fn of [...listeners]) fn();
    await tick();
    assert.equal(calls, 1, 'reads again as soon as the tab is visible');
    controller.abort(); await done;
  } finally {
    delete globalThis.document;
  }
});
