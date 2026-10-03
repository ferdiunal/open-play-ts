import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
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
const forbiddenProductPaths = [
  /(?:^|[\\/])route.?rush(?:[\\/]|[._-]|$)/i,
  /(?:^|[\\/])arena.?race(?:[\\/]|[._-]|$)/i,
  /(?:^|[\\/])artifacts[\\/]plugins(?:[\\/]|$)/i,
  /(?:^|[\\/])two-game(?:[\\/]|[._-]|$)/i,
  /(?:^|[\\/])examples[\\/][^\\/]*(?:generated|lifecycle)/i,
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

function assertGenericPath(path) {
  const normalized = path.replaceAll("\\", "/");
  for (const pattern of forbiddenProductPaths) {
    assert.doesNotMatch(normalized, pattern, `${normalized} contains forbidden boundary path ${pattern}`);
  }
}

test("generic SDK boundary excludes product artifacts, bindings, lifecycle names, and package leaks", async () => {
  const fixtureRoot = join(root, "test", "fixtures", "generic-plugin");
  const fixtureStat = await stat(fixtureRoot);
  assert.equal(fixtureStat.isDirectory(), true);

  const sourceFiles = [];
  for (const sourceRoot of ["src", "examples", "test", "artifacts"]) {
    try {
      sourceFiles.push(...await filesUnder(join(root, sourceRoot)));
    } catch (error) {
      assert.equal(error?.code, "ENOENT");
    }
  }

  for (const path of sourceFiles) {
    const relativePath = relative(root, path);
    assertGenericPath(relativePath);
    if (relativePath === boundaryTest) continue;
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
    assertGenericPath(packedPath);
    assert.doesNotMatch(packedPath, /(?:^|[\\/])(?:test|examples|artifacts)(?:[\\/]|$)/i);
    assertGenericContent(join(root, packedPath), await readFile(join(root, packedPath), "utf8"));
  }
});

if (process.env.SDK_BOUNDARY_PATH_PROBE !== "1") {
  test("boundary scan rejects a forbidden product path", async () => {
    const probeRoot = join(root, "test", "fixtures", "route-rush-boundary-probe");
    await mkdir(probeRoot, { recursive: true });
    try {
      await writeFile(join(probeRoot, "fixture.json"), "{}\n");
      const childEnvironment = { ...process.env };
      delete childEnvironment.NODE_TEST_CONTEXT;
      childEnvironment.SDK_BOUNDARY_PATH_PROBE = "1";
      const child = spawnSync(process.execPath, ["--test", fileURLToPath(import.meta.url)], {
        cwd: root,
        encoding: "utf8",
        env: childEnvironment,
      });
      assert.notEqual(child.status, 0, `${child.stdout}\n${child.stderr}`);
      assert.match(`${child.stdout}\n${child.stderr}`, /route-rush-boundary-probe/i);
    } finally {
      await rm(probeRoot, { recursive: true, force: true });
    }
  });
}
