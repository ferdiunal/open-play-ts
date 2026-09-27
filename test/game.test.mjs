import test from 'node:test';
import assert from 'node:assert/strict';

import { createGameClient, assertPluginBindingCompatibility, getPluginBindingMetadata } from '../dist/game.js';
import { createPluginBinding } from '../dist/plugin.js';
import { CrxError, ErrorKind } from '../dist/error.js';

const env = '00000000-0000-0000-0000-000000000001';
const player = '00000000-0000-0000-0000-000000000002';
const hash = 'b'.repeat(64);

function binding() {
  return createPluginBinding({
    pluginId: 'arena', version: '2026.09.13', schemaSha256: hash, protocolVersion: 1,
    codecProfile: 'plugin-v1-decimal-int64',
    schemas: {
      Input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      Output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
    },
    queries: {
      publicState: { name: 'publicState', kind: 'query', path: '/v1/arena/public-state', method: 'GET', requestSchema: 'Input', responseSchema: 'Output', schemaVersion: 1, retry: 'read', journal: 'none', access: 'public', requestMessageType: 'arena.query.public-state.request', responseMessageType: 'arena.query.public-state.response', idempotencyRequired: false },
    },
    commands: {
      updateState: { name: 'updateState', kind: 'command', path: '/v1/arena/state', method: 'POST', requestSchema: 'Input', responseSchema: 'Output', schemaVersion: 1, retry: 'same-key-command', journal: 'full', access: 'player', requestMessageType: 'arena.command.update-state.request', responseMessageType: 'arena.command.update-state.response', idempotencyRequired: true, receiptRetentionSeconds: 86400 },
    },
    modules: {},
  });
}

function fakePlayer(initialGeneration = 1n) {
  let state = {
    status: 'authenticated', environmentId: env, playerId: player,
    sessionId: '00000000-0000-0000-0000-000000000003', generation: initialGeneration,
  };
  const listeners = new Set();
  const children = { private: [], public: [] };
  const session = {
    get state() { return state; },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  return {
    player: {
      session,
      realtime: {},
      plugin: () => { const child = { disposed: false, dispose() { this.disposed = true; } }; children.private.push(child); return child; },
      publicPlugin: () => { const child = { disposed: false, dispose() { this.disposed = true; } }; children.public.push(child); return child; },
      async dispose() { state = { status: 'disposed' }; for (const listener of listeners) listener(state); },
    },
    children,
    setState(next) { state = next; for (const listener of listeners) listener(state); },
  };
}

test('binding compatibility compares exact schema/protocol/codec and optional exact version', () => {
  const generated = binding();
  const metadata = getPluginBindingMetadata(generated);
  assert.deepEqual(metadata, {
    pluginId: 'arena', version: '2026.09.13', schemaSha256: hash,
    protocolVersion: 1, codecProfile: 'plugin-v1-decimal-int64',
  });
  assertPluginBindingCompatibility(generated, { ...metadata });
  assertPluginBindingCompatibility(generated, { ...metadata, version: undefined });
  assert.throws(
    () => assertPluginBindingCompatibility(generated, { ...metadata, schemaSha256: 'c'.repeat(64) }),
    (error) => error instanceof CrxError && error.kind === ErrorKind.UpgradeRequired,
  );
  assert.throws(
    () => assertPluginBindingCompatibility(generated, { ...metadata, version: '2026.09.14' }),
    (error) => error instanceof CrxError && error.kind === ErrorKind.UpgradeRequired,
  );
});

test('GameClient fences private children on session generation changes and disposes both surfaces', async () => {
  const fake = fakePlayer();
  const generated = binding();
  const client = createGameClient({ player: fake.player });
  const privateChild = client.plugin(generated, {
    pluginId: 'arena', schemaSha256: hash, protocolVersion: 1,
    codecProfile: 'plugin-v1-decimal-int64', version: '2026.09.13',
  });
  const publicChild = client.publicPlugin(generated);
  assert.equal(fake.children.private.length, 1);
  assert.equal(fake.children.public.length, 1);

  fake.setState({ ...fake.player.session.state, generation: 2n });
  assert.equal(fake.children.private[0].disposed, true);
  assert.equal(fake.children.public[0].disposed, false);
  assert.equal(client.player, fake.player);
  void privateChild;
  void publicChild;

  await client.dispose();
  assert.equal(fake.children.public[0].disposed, true);
  // An injected PlayerClient remains owned by its caller.
  assert.notEqual(fake.player.session.state.status, 'disposed');
  await client.dispose();
});

test('GameClient rejects ambiguous construction and owns a created PlayerClient', async () => {
  assert.throws(() => createGameClient({}), (error) => error instanceof CrxError && error.kind === ErrorKind.Configuration);
  assert.throws(() => createGameClient({ player: fakePlayer().player, playerOptions: { baseUrl: 'https://api.example.test', environmentId: env } }), (error) => error instanceof CrxError && error.kind === ErrorKind.Configuration);
  const client = createGameClient({ playerOptions: { baseUrl: 'https://api.example.test', environmentId: env, fetch: async () => new Response(null, { status: 204 }) } });
  await client.dispose();
  assert.equal(client.player.session.state.status, 'disposed');
});
