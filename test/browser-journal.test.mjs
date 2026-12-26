import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserAdapter, journalStorageKey } from '../dist/browser.js';
import { createBoundPlugin, createPluginBinding } from '../dist/plugin.js';
import { CrxError, ErrorKind } from '../dist/error.js';

class FakeRequest {
  result = undefined;
  onsuccess = null;
  onerror = null;
  onupgradeneeded = null;
}

class FakeObjectStore {
  constructor(transaction, records) { this.transaction = transaction; this.records = records; }
  get(key) { return this.#request(() => this.records.get(key)); }
  getAll() { return this.#request(() => [...this.records.values()]); }
  add(value) {
    return this.#request(() => {
      if (this.records.has(value.storageKey)) throw new Error('constraint');
      this.records.set(value.storageKey, structuredClone(value));
      return undefined;
    });
  }
  put(value) { return this.#request(() => { this.records.set(value.storageKey, structuredClone(value)); return undefined; }); }
  delete(key) { return this.#request(() => { this.records.delete(key); return undefined; }); }
  #request(action) {
    const request = new FakeRequest();
    this.transaction.pending++;
    queueMicrotask(() => {
      if (this.transaction.aborted) { this.transaction.pending--; return; }
      try {
        request.result = action();
        request.onsuccess?.({ target: request });
      } catch (error) {
        request.error = error;
        request.onerror?.({ target: request });
        this.transaction.abort();
      } finally {
        this.transaction.pending--;
        this.transaction.completeIfIdle();
      }
    });
    return request;
  }
}

class FakeTransaction {
  pending = 0;
  aborted = false;
  oncomplete = null;
  onerror = null;
  onabort = null;
  constructor(database, mode) { this.database = database; this.mode = mode; }
  objectStore(name) {
    if (name !== 'commands' || this.database.closed) throw new Error('store unavailable');
    return new FakeObjectStore(this, this.database.records);
  }
  abort() {
    if (this.aborted) return;
    this.aborted = true;
    queueMicrotask(() => { this.onerror?.({}); this.onabort?.({}); });
  }
  completeIfIdle() {
    if (this.pending === 0 && !this.aborted) queueMicrotask(() => { if (!this.aborted) this.oncomplete?.({}); });
  }
}

class FakeDatabase {
  closed = false;
  records = new Map();
  objectStoreNames = { contains: (name) => name === 'commands' };
  onversionchange = null;
  createObjectStore(name) { if (name !== 'commands') throw new Error('unsupported store'); return new FakeObjectStore({ pending: 0 }, this.records); }
  transaction(name, mode) { if (name !== 'commands' || this.closed) throw new Error('closed'); return new FakeTransaction(this, mode); }
  close() { this.closed = true; }
}

class FakeIndexedDbFactory {
  databases = new Map();
  open(name) {
    const request = new FakeRequest();
    queueMicrotask(() => {
      const database = this.databases.get(name) ?? new FakeDatabase();
      const fresh = !this.databases.has(name);
      this.databases.set(name, database);
      request.result = database;
      if (fresh) request.onupgradeneeded?.({ target: request });
      request.onsuccess?.({ target: request });
    });
    return request;
  }
}

const scope = {
  origin: 'https://api.example.test',
  environmentId: '00000000-0000-0000-0000-000000000001',
  playerId: '00000000-0000-0000-0000-000000000002',
  pluginId: 'arena',
  schemaHash: 'a'.repeat(64),
};

function record(overrides = {}) {
  const key = overrides.key ?? 'key-1';
  const recordScope = overrides.scope ?? scope;
  const createdAtMs = overrides.createdAtMs ?? Date.now();
  const expiresAtMs = overrides.expiresAtMs ?? createdAtMs + 2_000;
  return {
    storageKey: journalStorageKey(recordScope, key),
    key, scope: { ...recordScope }, operation: 'setState', schemaVersion: 1,
    payload: { value: true }, fingerprint: 'b'.repeat(64), expectedVersion: 7n,
    state: 'prepared', createdAtMs, expiresAtMs, ...overrides,
  };
}

function commandBinding(schemaHash = scope.schemaHash) {
  return createPluginBinding({
    pluginId: 'arena', version: 1, schemaSha256: schemaHash, protocolVersion: 1, codecProfile: 'plugin-v1-decimal-int64',
    schemas: {
      Input: { type: 'object', properties: { value: { type: 'boolean' } }, required: ['value'], additionalProperties: false },
      Output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
    },
    commands: {
      setState: { name: 'setState', kind: 'command', path: '/v1/arena/state', resultPath: '/v1/arena/state/result', method: 'POST', requestSchema: 'Input', responseSchema: 'Output', schemaVersion: 1, retry: 'same-key-command', journal: 'full', requestMessageType: 'arena.command.set-state.request', responseMessageType: 'arena.command.set-state.response', idempotencyRequired: true, receiptRetentionSeconds: 86400 },
    },
  });
}

function journalReturning(value) {
  return {
    put: async () => {}, get: async () => value, list: async () => [], remove: async () => {},
    update: async () => value,
  };
}

test('IndexedDB journal atomic put/update, fingerprint, expectedVersion ve expiry davranışını korur', async () => {
  const adapter = createBrowserAdapter({ journal: 'indexeddb', indexedDB: new FakeIndexedDbFactory(), databaseName: 'journal-test', BroadcastChannel: undefined });
  try {
    assert.equal(adapter.capabilities.indexedDb, true);
    await adapter.journal.put(record());
    const read = await adapter.journal.get(scope, 'key-1');
    assert.equal(read.expectedVersion, 7n);
    assert.equal(read.payload.value, true);
    assert.equal(read.fingerprint, 'b'.repeat(64));
    await adapter.journal.update(scope, 'key-1', { state: 'sending', recoveryReference: 'receipt-1' });
    const updated = await adapter.journal.get(scope, 'key-1');
    assert.equal(updated.state, 'sending');
    assert.equal(updated.recoveryReference, 'receipt-1');
    await adapter.journal.update(scope, 'key-1', { state: 'uncertain' });
    assert.equal((await adapter.journal.list(scope)).length, 1);
    await assert.rejects(adapter.journal.get({ ...scope, schemaHash: 'bad' }, 'key-1'), error => error instanceof CrxError && error.kind === ErrorKind.Storage);
    await assert.rejects(adapter.journal.put(record({ key: 'key-2', storageKey: journalStorageKey(scope, 'key-1'), fingerprint: 'c'.repeat(64) })), error => error instanceof CrxError && error.kind === ErrorKind.Storage);
  } finally { await adapter.dispose(); }
});

test('reference-only journal credential alanlarını ve secret görünümlü recovery reference değerlerini saklamaz', async () => {
  const adapter = createBrowserAdapter({ journal: 'memory', BroadcastChannel: undefined });
  try {
    await assert.rejects(adapter.journal.put(record({ payload: { password: 'do-not-store' } })), error => error instanceof CrxError && error.kind === ErrorKind.Storage);
    const reference = record({ key: 'key-2', storageKey: `${scope.origin.length}:${scope.origin}|${scope.environmentId.length}:${scope.environmentId}|${scope.playerId.length}:${scope.playerId}|5:arena|64:${scope.schemaHash}|0:|5:key-2`, payload: null, recoveryReference: 'receipt-2' });
    await adapter.journal.put(reference);
    assert.equal((await adapter.journal.get(scope, 'key-2')).payload, null);
    await assert.rejects(adapter.journal.put(record({ key: 'key-3', storageKey: `${scope.origin.length}:${scope.origin}|${scope.environmentId.length}:${scope.environmentId}|${scope.playerId.length}:${scope.playerId}|5:arena|64:${scope.schemaHash}|0:|5:key-3`, payload: null, recoveryReference: 'token-secret' })), error => error instanceof CrxError && error.kind === ErrorKind.Storage);
  } finally { await adapter.dispose(); }
});

test('player-bound plugin trusted server operasyonlarını callable veya resumable yapmaz', async () => {
  const hash = 'e'.repeat(64);
  const binding = createPluginBinding({
    pluginId: 'arena', version: 1, schemaSha256: hash, protocolVersion: 1, codecProfile: 'plugin-v1-decimal-int64',
    schemas: { Input: { type: 'object', properties: { value: { type: 'boolean' } }, required: ['value'], additionalProperties: false }, Output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } },
    queries: { serverState: { name: 'serverState', kind: 'query', path: '/v1/arena/server-state', method: 'GET', requestSchema: 'Input', responseSchema: 'Output', schemaVersion: 1, retry: 'read', journal: 'none', access: 'server', requestMessageType: 'arena.query.server-state.request', responseMessageType: 'arena.query.server-state.response', idempotencyRequired: false } },
    commands: { provisionState: { name: 'provisionState', kind: 'command', path: '/v1/arena/provision', method: 'POST', requestSchema: 'Input', responseSchema: 'Output', schemaVersion: 1, retry: 'same-key-command', journal: 'full', access: 'server', requestMessageType: 'arena.command.provision-state.request', responseMessageType: 'arena.command.provision-state.response', idempotencyRequired: true, receiptRetentionSeconds: 86400 } },
  });
  let sends = 0;
  const bound = createBoundPlugin(binding, { request: async () => { sends++; return { ok: true }; } }, { scope: { ...scope, schemaHash: hash } });
  assert.deepEqual(Object.keys(bound.queries), []);
  assert.deepEqual(Object.keys(bound.commands), []);
  await assert.rejects(
    bound.resumeCommand('server-key', 'provisionState'),
    error => error instanceof CrxError && error.kind === ErrorKind.CapabilityUnavailable && error.operation === 'provisionState',
  );
  assert.equal(sends, 0);
});

test('send-before-persist journal hatası network gönderimini kesinlikle başlatmaz', async () => {
  const hash = 'd'.repeat(64);
  const binding = createPluginBinding({
    pluginId: 'arena', version: 1, schemaSha256: hash, protocolVersion: 1, codecProfile: 'plugin-v1-decimal-int64',
    schemas: { Input: { type: 'object', properties: { value: { type: 'boolean' } }, required: ['value'], additionalProperties: false }, Output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } },
    commands: { setState: { name: 'setState', kind: 'command', path: '/v1/arena/state', method: 'POST', requestSchema: 'Input', responseSchema: 'Output', schemaVersion: 1, retry: 'same-key-command', journal: 'full', requestMessageType: 'arena.command.set-state.request', responseMessageType: 'arena.command.set-state.response', idempotencyRequired: true, receiptRetentionSeconds: 86400 } },
  });
  let sends = 0;
  const failingJournal = {
    put: async () => {}, get: async () => null, list: async () => [], remove: async () => {},
    update: async () => { throw new CrxError(ErrorKind.Storage); },
  };
  const bound = createBoundPlugin(binding, { request: async () => { sends++; return { ok: true }; } }, { scope: { ...scope, schemaHash: hash }, journal: failingJournal });
  const handle = await bound.commands.setState.prepare({ value: true }, { idempotencyKey: 'journal-key' });
  await assert.rejects(handle.send(), error => error instanceof CrxError && error.kind === ErrorKind.Storage);
  assert.equal(sends, 0);
});

test('a journal that fails before a repeat keeps the command uncertain', async () => {
  let sends = 0;
  let broken = false;
  const journal = {
    put: async () => {}, get: async () => null, list: async () => [], remove: async () => {},
    update: async () => { if (broken) throw new CrxError(ErrorKind.Storage); },
  };
  const binding = commandBinding();
  const bound = createBoundPlugin(binding, { request: async () => { sends++; throw new CrxError(ErrorKind.Network); } }, { scope: { ...scope, schemaHash: binding.schemaSha256 }, journal });
  const handle = await bound.commands.setState.prepare({ value: true }, { idempotencyKey: 'journal-key' });
  await assert.rejects(handle.send(), error => error instanceof CrxError && error.deliveryState === 'uncertain');
  assert.equal(handle.state, 'uncertain');

  // The first send may have been applied; a repeat that never left this client says nothing about it.
  broken = true;
  await assert.rejects(handle.resume(), error => error instanceof CrxError && error.kind === ErrorKind.Storage && error.deliveryState === 'uncertain');
  assert.equal(sends, 1);
  assert.equal(handle.state, 'uncertain');
});

test('common logical executor native execute yolunu seçer ve legacy request fallback attempt kimliğini korur', async () => {
  const binding = commandBinding();
  let legacyCalls = 0;
  const attempts = [];
  const nativeBound = createBoundPlugin(binding, {
    request: async () => { legacyCalls++; throw new Error('legacy request must not run'); },
    execute: async (attempt, options) => {
      attempts.push({ attempt, options });
      return { ok: true };
    },
  }, { scope });
  const nativeHandle = await nativeBound.commands.setState.prepare(
    { value: true },
    { idempotencyKey: 'native-execute-key', expectedVersion: 7n },
  );
  assert.equal((await nativeHandle.send({ timeoutMs: 123 })).ok, true);
  assert.equal(legacyCalls, 0);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].attempt.definition.name, 'setState');
  assert.equal(attempts[0].attempt.payload.value, true);
  assert.equal(attempts[0].attempt.idempotencyKey, 'native-execute-key');
  assert.equal(attempts[0].attempt.expectedVersion, 7n);
  assert.match(attempts[0].attempt.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(attempts[0].options.timeoutMs, 123);

  let fallbackOptions;
  const legacyBound = createBoundPlugin(binding, {
    request: async (_operation, _payload, options) => {
      fallbackOptions = options;
      return { ok: true };
    },
  }, { scope });
  const legacyHandle = await legacyBound.commands.setState.prepare(
    { value: false },
    { idempotencyKey: 'legacy-fallback-key', expectedVersion: 11n },
  );
  await legacyHandle.send();
  assert.equal(fallbackOptions.idempotencyKey, 'legacy-fallback-key');
  assert.equal(fallbackOptions.expectedVersion, 11n);
  assert.match(fallbackOptions.requestId, /^[0-9a-f-]{36}$/);
});

test('typed command lookup committed sonucunu decode eder ve pending/rejected/expired replay kapısını kapatır', async () => {
  const statuses = ['pending', 'rejected', 'expired'];
  for (const status of statuses) {
    let sends = 0;
    let lookups = 0;
    const binding = commandBinding();
    const executor = {
      request: async () => { sends++; throw new CrxError(ErrorKind.Network); },
      lookup: async () => { lookups++; return { status }; },
    };
    const bound = createBoundPlugin(binding, executor, { scope });
    const handle = await bound.commands.setState.prepare({ value: true }, { idempotencyKey: `lookup-${status}` });
    await assert.rejects(handle.send(), error => error instanceof CrxError && error.kind === ErrorKind.Network && error.deliveryState === 'uncertain');
    assert.deepEqual(await handle.lookup(), { status });
    await assert.rejects(handle.resume(), error => error instanceof CrxError && error.deliveryState === (status === 'rejected' ? 'rejected' : 'uncertain'));
    assert.equal(sends, 1);
    assert.equal(lookups, status === 'rejected' ? 1 : 2);
  }

  let sends = 0;
  const committed = createBoundPlugin(commandBinding(), {
    request: async () => { sends++; throw new CrxError(ErrorKind.Network); },
    lookup: async () => ({ status: 'committed', body: { ok: true } }),
  }, { scope });
  const committedHandle = await committed.commands.setState.prepare({ value: true }, { idempotencyKey: 'lookup-committed' });
  await assert.rejects(committedHandle.send(), error => error instanceof CrxError && error.kind === ErrorKind.Network);
  const committedOutcome = await committedHandle.lookup();
  assert.equal(committedOutcome.status, 'committed');
  assert.equal(committedOutcome.result.ok, true);
  assert.equal(committedHandle.state, 'confirmed');
  assert.equal(sends, 1);
});

test('typed notFound ve güvenli lookup network hatası yalnız aynı idempotency key ile replay eder', async () => {
  for (const lookupOutcome of [{ status: 'notFound' }, new CrxError(ErrorKind.Network)]) {
    let sends = 0;
    const keys = [];
    const bound = createBoundPlugin(commandBinding(), {
      request: async (_operation, _payload, options) => {
        sends++;
        keys.push(options.idempotencyKey);
        if (sends === 1) throw new CrxError(ErrorKind.Network);
        return { ok: true };
      },
      lookup: async () => {
        if (lookupOutcome instanceof CrxError) throw lookupOutcome;
        return lookupOutcome;
      },
    }, { scope });
    const handle = await bound.commands.setState.prepare({ value: true }, { idempotencyKey: 'exact-replay-key' });
    await assert.rejects(handle.send(), error => error instanceof CrxError && error.kind === ErrorKind.Network);
    assert.equal((await handle.resume()).ok, true);
    assert.equal(sends, 2);
    assert.deepEqual(keys, ['exact-replay-key', 'exact-replay-key']);
  }
});

test('malformed committed lookup sonucu exact-key replay yapmadan contract hatası üretir', async () => {
  let sends = 0;
  const bound = createBoundPlugin(commandBinding(), {
    request: async () => { sends++; throw new CrxError(ErrorKind.Network); },
    lookup: async () => ({ status: 'committed', body: { ok: 'not-boolean' } }),
  }, { scope });
  const handle = await bound.commands.setState.prepare({ value: true }, { idempotencyKey: 'malformed-lookup' });
  await assert.rejects(handle.send(), error => error instanceof CrxError && error.kind === ErrorKind.Network);
  await assert.rejects(handle.resume(), error => error instanceof CrxError && error.kind === ErrorKind.Contract && error.deliveryState === 'uncertain');
  assert.equal(sends, 1);
});

test('reload bozuk fingerprint kaydını ağ isteğinden önce storage hatasıyla durdurur', async () => {
  const binding = commandBinding();
  let sends = 0;
  const bound = createBoundPlugin(binding, { request: async () => { sends++; return { ok: true }; } }, {
    scope, journal: journalReturning(record({ fingerprint: 'c'.repeat(64) })),
  });
  await assert.rejects(bound.resumeCommand('key-1', 'setState'), error => error instanceof CrxError && error.kind === ErrorKind.Storage);
  assert.equal(sends, 0);
});

test('reload expectedVersion değişikliği fingerprint eşleşmesini bozarsa command tekrar gönderilmez', async () => {
  const binding = commandBinding();
  const prepared = await createBoundPlugin(binding, { request: async () => ({ ok: true }) }, { scope })
    .commands.setState.prepare({ value: true }, { idempotencyKey: 'key-1', expectedVersion: 7n });
  let sends = 0;
  const bound = createBoundPlugin(binding, { request: async () => { sends++; return { ok: true }; } }, {
    scope, journal: journalReturning(record({ fingerprint: prepared.fingerprint, expectedVersion: 8n })),
  });
  await assert.rejects(bound.resumeCommand('key-1', 'setState'), error => error instanceof CrxError && error.kind === ErrorKind.Storage);
  assert.equal(sends, 0);
});

test('expired IndexedDB journal kaydı get ve list sırasında görünmez', async () => {
  const factory = new FakeIndexedDbFactory();
  const adapter = createBrowserAdapter({ journal: 'indexeddb', indexedDB: factory, databaseName: 'journal-expiry', BroadcastChannel: undefined });
  try {
    const now = Date.now();
    await adapter.journal.put(record({ createdAtMs: now - 2_000, expiresAtMs: now - 1_000 }));
    await adapter.journal.put(record({ key: 'key-2', createdAtMs: now, expiresAtMs: now + 10_000 }));
    assert.equal(await adapter.journal.get(scope, 'key-1'), null);
    assert.deepEqual((await adapter.journal.list(scope, { nowMs: now })).map((item) => item.key), ['key-2']);
    const database = factory.databases.get('journal-expiry');
    assert.ok(database);
    assert.equal(database.records.has(journalStorageKey(scope, 'key-1')), false);
    assert.equal(database.records.has(journalStorageKey(scope, 'key-2')), true);
  } finally { await adapter.dispose(); }
});

test('IndexedDB capability yokluğu explicit fallback olmadan Storage, izinle memory olarak görünür', async () => {
  assert.throws(
    () => createBrowserAdapter({ journal: 'indexeddb', indexedDB: null, navigator: {}, BroadcastChannel: null }),
    (error) => error instanceof CrxError && error.kind === ErrorKind.Storage,
  );
  const adapter = createBrowserAdapter({ journal: 'indexeddb', indexedDB: null, navigator: {}, allowMemoryFallback: true, BroadcastChannel: null });
  try {
    assert.deepEqual(adapter.capabilities, { indexedDb: false, crossTabLocks: false, broadcast: false });
    await adapter.journal.put(record({ key: 'memory-key' }));
    assert.equal((await adapter.journal.get(scope, 'memory-key')).key, 'memory-key');
  } finally { await adapter.dispose(); await adapter.dispose(); }
});

test('explicit navigator injection disables the global Web Locks fallback', async () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { locks: { request() { throw new Error('capability detection must not request a lock'); } } },
  });
  let inherited;
  let disabled;
  try {
    inherited = createBrowserAdapter({ journal: 'memory', BroadcastChannel: null });
    disabled = createBrowserAdapter({ journal: 'memory', navigator: {}, BroadcastChannel: null });
    assert.equal(inherited.capabilities.crossTabLocks, true);
    assert.equal(disabled.capabilities.crossTabLocks, false);
  } finally {
    await inherited?.dispose();
    await disabled?.dispose();
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
  }
});

test('IndexedDB open/transaction reddi typed Storage hatası olarak kapanır', async () => {
  const deniedFactory = { open() { throw new Error('indexeddb denied'); } };
  const adapter = createBrowserAdapter({ journal: 'indexeddb', indexedDB: deniedFactory, BroadcastChannel: undefined });
  try {
    await assert.rejects(adapter.journal.list(scope), (error) => error instanceof CrxError && error.kind === ErrorKind.Storage);
  } finally { await adapter.dispose(); }
});

test('IndexedDB transaction/storage hatası güvenli Storage hatasına çevrilir', async () => {
  const factory = new FakeIndexedDbFactory();
  const adapter = createBrowserAdapter({ journal: 'indexeddb', indexedDB: factory, databaseName: 'journal-failure', BroadcastChannel: undefined });
  try {
    await adapter.journal.put(record());
    const database = factory.databases.get('journal-failure');
    assert.ok(database);
    database.close();
    await assert.rejects(adapter.journal.get(scope, 'key-1'), error => error instanceof CrxError && error.kind === ErrorKind.Storage);
  } finally { await adapter.dispose(); }
});

test('foreign player veya schema pin journal kaydı resume sırasında scope dışı reddedilir', async () => {
  const binding = commandBinding();
  const foreignPlayer = { ...scope, playerId: '00000000-0000-0000-0000-000000000003' };
  const foreignPin = { ...scope, schemaHash: 'c'.repeat(64) };
  const executor = { request: async () => ({ ok: true }) };
  const playerBound = createBoundPlugin(binding, executor, { scope, journal: journalReturning(record({ scope: foreignPlayer })) });
  const pinBound = createBoundPlugin(binding, executor, { scope, journal: journalReturning(record({ scope: foreignPin })) });
  await assert.rejects(playerBound.resumeCommand('key-1', 'setState'), error => error instanceof CrxError && error.kind === ErrorKind.Storage);
  await assert.rejects(pinBound.resumeCommand('key-1', 'setState'), error => error instanceof CrxError && error.kind === ErrorKind.Storage);
});
