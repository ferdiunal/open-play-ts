// SPEC-0371 (Open Play SPEC-0148 S1b, K20): realtime modül tanımının isteğe bağlı `stateKeepalive` ve `stateRetentionMs`
// alanları. Rust serde'nin ürettiği tel adlarıyla (`input_only` / `lease_heartbeat`, ms tamsayısı) birebir eşlenir; SDK
// Rust descriptor doğrulamasının aynısını uygular (`stateTtlMs ≤ stateRetentionMs ≤ 900 000`, `lease_heartbeat` yalnız
// state'i olan modülde). Alanlar yoksa modül bugünkü gibidir; varsayılanlar artefakta yazılmaz.
// Open Play repo kopyası ürün artefaktını okur; bu paket ürün artefaktı taşımadığından (SPEC-0363) aynı iddialar nötr
// generic fixture'ın `primary` modülüne alanlar eklenerek sınanır.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createPluginBinding } from '../dist/plugin.js';
import { generatePluginBinding } from '../dist/codegen.js';
import { CrxError, ErrorKind } from '../dist/error.js';

const fixtureJson = await readFile(new URL('../test/fixtures/generic-plugin/plugin.schema.json', import.meta.url), 'utf8');
const artifact = () => JSON.parse(fixtureJson);
const isCodegen = (error) => error instanceof CrxError && error.kind === ErrorKind.Codegen;

/** `primary` modülü değiştirilmiş fixture; diğer her şey checked-in generic fixture'dır. */
function withPrimary(change) {
  const copy = artifact();
  change(copy.modules.primary);
  return copy;
}

/** Rust artefaktının keep-alive'lı modül biçimi: `lease_heartbeat`, 600 000 ms saklama, lease TTL'i 30 000 ms. */
const withHeartbeat = () => withPrimary((primary) => {
  primary.stateKeepalive = 'lease_heartbeat';
  primary.stateRetentionMs = 600000;
});

/** State mesajı olmayan (signal) bir modül ekler; `lease_heartbeat` burada geçersizdir. */
function withSignalModule(extra) {
  const copy = artifact();
  copy.modules.cosmeticPing = {
    moduleId: 'generic-fixture.cosmetic-ping',
    events: { ping: { messageType: 'generic-fixture.cosmetic-ping.ping', schema: 'Input', schemaVersion: 1, delivery: 'best_effort_signal' } },
    signals: {},
    authorityMode: 'client_cosmetic',
    deliveryClass: 'ephemeral_signal',
    interestPolicy: 'authorized_scene',
    stateTtlMs: 30000,
    sequencePolicy: 'latest',
    ...extra,
  };
  return copy;
}

test('K20 alanları serde tel adlarıyla binding\'e geçer; alan taşımayan modül alan kazanmaz', () => {
  const plain = createPluginBinding(artifact());
  for (const name of ['primary', 'secondary']) {
    assert.equal(Object.hasOwn(plain.modules[name], 'stateKeepalive'), false, name);
    assert.equal(Object.hasOwn(plain.modules[name], 'stateRetentionMs'), false, name);
  }
  const raw = withHeartbeat();
  assert.equal(raw.modules.primary.stateTtlMs, 30000, 'lease TTL is unchanged');
  const binding = createPluginBinding(raw);
  assert.equal(binding.modules.primary.stateKeepalive, 'lease_heartbeat');
  assert.equal(binding.modules.primary.stateRetentionMs, 600000);
  assert.equal(binding.modules.primary.stateTtlMs, 30000);
  assert.equal(Object.hasOwn(binding.modules.secondary, 'stateKeepalive'), false);
  assert.equal(Object.hasOwn(binding.modules.secondary, 'stateRetentionMs'), false);
  assert.ok(Object.isFrozen(binding.modules.primary));
});

test('K20 alanları generated binding\'e kayıpsız gidip döner', () => {
  const artifactJson = JSON.stringify(withHeartbeat());
  const generated = generatePluginBinding({ artifactJson, expectedSchemaSha256: artifact().schemaSha256 });
  assert.match(generated.source, /"stateKeepalive":"lease_heartbeat"/);
  assert.match(generated.source, /"stateRetentionMs":600000/);
  const explicit = withPrimary((primary) => { primary.stateKeepalive = 'input_only'; });
  const binding = createPluginBinding(explicit);
  assert.equal(binding.modules.primary.stateKeepalive, 'input_only', 'an explicit default is accepted');
  assert.equal(Object.hasOwn(binding.modules.primary, 'stateRetentionMs'), false);
});

test('K20 alanları Rust descriptor sınırlarıyla fail-closed doğrulanır', () => {
  const rejects = (candidate, label) => assert.throws(() => createPluginBinding(candidate), isCodegen, label);
  rejects(withPrimary((primary) => { primary.stateKeepalive = 'heartbeat'; }), 'unknown keepalive');
  rejects(withPrimary((primary) => { primary.stateKeepalive = 'LeaseHeartbeat'; }), 'Rust variant name is not the wire name');
  rejects(withPrimary((primary) => { primary.stateKeepalive = null; }), 'null keepalive');
  rejects(withPrimary((primary) => { primary.stateRetentionMs = 29999; }), 'retention below stateTtlMs');
  rejects(withPrimary((primary) => { primary.stateRetentionMs = 900001; }), 'retention above the host ceiling');
  rejects(withPrimary((primary) => { primary.stateRetentionMs = 600000.5; }), 'fractional retention');
  rejects(withPrimary((primary) => { primary.stateRetentionMs = '600000'; }), 'string retention');
  rejects(withSignalModule({ stateKeepalive: 'lease_heartbeat' }), 'lease_heartbeat without a state message');
  assert.ok(createPluginBinding(withSignalModule({ stateKeepalive: 'input_only' })), 'input_only is valid without state');
  assert.ok(createPluginBinding(withPrimary((primary) => { primary.stateRetentionMs = 30000; })), 'retention == stateTtlMs');
  assert.ok(createPluginBinding(withPrimary((primary) => { primary.stateRetentionMs = 900000; })), 'retention == ceiling');
});
