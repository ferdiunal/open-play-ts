import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { generatePluginBinding } from "../dist/codegen.js";
import { CrxError, ErrorKind } from "../dist/error.js";
import { assertPluginBindingCompatibility } from "../dist/game.js";
import { createPluginBinding } from "../dist/player.js";

const fixtures = [
  {
    pluginId: "generic-fixture",
    artifact: new URL("../test/fixtures/generic-plugin/plugin.schema.json", import.meta.url),
    generated: new URL("../test/fixtures/generic-plugin/binding.generated.ts", import.meta.url),
    hash: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
  },
];

const isKind = (kind) => (error) => error instanceof CrxError && error.kind === kind;
const exactPin = (binding) => ({
  pluginId: binding.pluginId,
  schemaSha256: binding.schemaSha256,
  protocolVersion: binding.protocolVersion,
  codecProfile: binding.codecProfile,
  version: binding.version,
});

async function loadFixture(fixture) {
  const artifactJson = await readFile(fixture.artifact, "utf8");
  return { artifactJson, artifact: JSON.parse(artifactJson) };
}

test("generic fixture artifact checked-in binding ile byte-exact codegen drift kapısındadır", async () => {
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  for (const fixture of fixtures) {
    const { artifactJson } = await loadFixture(fixture);
    const generated = generatePluginBinding({
      artifactJson,
      expectedSchemaSha256: fixture.hash,
    });
    assert.equal(generated.pluginId, fixture.pluginId);
    assert.equal(generated.schemaSha256, fixture.hash);
    assert.equal(generated.source, await readFile(fixture.generated, "utf8"));
    const check = spawnSync(process.execPath, [
      cli,
      "plugins",
      "generate",
      "--input",
      fileURLToPath(fixture.artifact),
      "--schema-sha256",
      fixture.hash,
      "--output",
      fileURLToPath(fixture.generated),
      "--check",
    ], { encoding: "utf8", timeout: 10_000 });
    assert.equal(check.status, 0, check.stdout + check.stderr);
    assert.throws(() => generatePluginBinding({
      artifactJson,
      expectedSchemaSha256: "0".repeat(64),
    }), isKind(ErrorKind.Codegen));
  }
});

test("generic fixture codec'i int64 sınırlarını decimal string wire ve bigint model olarak korur", async () => {
  const fixtureData = await loadFixture(fixtures[0]);
  const binding = createPluginBinding(fixtureData.artifact);

  const encodedState = binding.codec.encode("State", { position: -1_000_000n });
  assert.equal(encodedState.position, "-1000000");
  assert.equal(Object.getPrototypeOf(encodedState), null);
  const decodedState = binding.codec.decodeValue("State", { position: "1000000" });
  assert.equal(decodedState.position, 1_000_000n);
  assert.throws(
    () => binding.codec.encode("State", { position: 1_000_001n }),
    isKind(ErrorKind.Contract),
  );
  assert.throws(
    () => binding.codec.decodeValue("State", { position: "01" }),
    isKind(ErrorKind.Contract),
  );
});

test("exact eski/yeni pinler birlikte doğrulanır; bilinmeyen schema veya protokol upgrade-required olur", async () => {
  const { artifact } = await loadFixture(fixtures[0]);
  const current = createPluginBinding(artifact);
  const previousArtifact = structuredClone(artifact);
  previousArtifact.version = "0.9.0";
  previousArtifact.schemaSha256 = "a".repeat(64);
  const previous = createPluginBinding(previousArtifact);

  assert.doesNotThrow(() => assertPluginBindingCompatibility(current, exactPin(current)));
  assert.doesNotThrow(() => assertPluginBindingCompatibility(previous, exactPin(previous)));
  assert.throws(
    () => assertPluginBindingCompatibility(current, exactPin(previous)),
    isKind(ErrorKind.UpgradeRequired),
  );
  assert.throws(
    () => assertPluginBindingCompatibility(current, {
      ...exactPin(current),
      protocolVersion: current.protocolVersion + 1,
    }),
    isKind(ErrorKind.UpgradeRequired),
  );
});

test("release lock Rust artifact pinlerini ve modül namespace'lerini sabitler", async () => {
  const lockUrl = new URL("../test/fixtures/generic-plugin/release-lock.json", import.meta.url);
  const lock = JSON.parse(await readFile(lockUrl, "utf8"));
  assert.equal(lock.formatVersion, 1);
  for (const fixture of fixtures) {
    const { artifact } = await loadFixture(fixture);
    const pinned = lock.plugins[fixture.pluginId];
    assert.equal(pinned.schemaSha256, artifact.schemaSha256);
    assert.equal(pinned.version, artifact.version);
    assert.equal(pinned.protocolVersion, artifact.protocolVersion);
    assert.equal(pinned.codecProfile, artifact.codecProfile);
    assert.deepEqual(pinned.modules, Object.values(artifact.modules).map((module) => module.moduleId));
  }
});
