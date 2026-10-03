import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const boundaryTest = relative(root, fileURLToPath(import.meta.url));
const forbiddenProductContent = [
  /route.?rush/i,
  /arena.?race/i,
  /artifacts[\\/]plugins/i,
  /(?:^|[\\/])two-game(?:[\\/]|$)/i,
];

async function filesUnder(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesUnder(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

function assertGenericContent(path, content) {
  for (const pattern of forbiddenProductContent) {
    assert.doesNotMatch(content, pattern, `${relative(root, path)} contains ${pattern}`);
  }
}

test("generic SDK boundary excludes product artifacts, bindings, lifecycle names, and package leaks", async () => {
  const fixtureRoot = join(root, "test", "fixtures", "generic-plugin");
  const fixtureStat = await stat(fixtureRoot);
  assert.equal(fixtureStat.isDirectory(), true);

  const sourceFiles = [
    ...await filesUnder(join(root, "examples")),
    ...await filesUnder(join(root, "test")),
  ];
  const artifactRoot = join(root, "artifacts");
  try {
    sourceFiles.push(...await filesUnder(artifactRoot));
  } catch (error) {
    assert.equal(error?.code, "ENOENT");
  }

  for (const path of sourceFiles) {
    if (relative(root, path) === boundaryTest) continue;
    assert.doesNotMatch(relative(root, path), /(?:^|[\\/])two-game(?:[\\/]|$)/i);
    assertGenericContent(path, await readFile(path, "utf8"));
  }

  const pack = spawnSync("npm", ["pack", "--ignore-scripts", "--dry-run", "--json"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(pack.status, 0, `${pack.stdout}\n${pack.stderr}`);
  const packedFiles = JSON.parse(pack.stdout)[0]?.files ?? [];
  assert.ok(packedFiles.length > 0);
  for (const entry of packedFiles) {
    const packedPath = entry.path.replace(/^package[\\/]/, "");
    assert.doesNotMatch(packedPath, /(?:^|[\\/])(?:test|examples|artifacts)(?:[\\/]|$)/i);
    assertGenericContent(join(root, packedPath), await readFile(join(root, packedPath), "utf8"));
  }
});
