import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const productPattern = (...parts) => parts.join("");
const pathSeparator = String.raw`[\\/]`;
const pathPrefix = `(?:^|${pathSeparator})`;
const pathSuffix = `(?:${pathSeparator}|[._-]|$)`;
const productA = productPattern("route", ".?", "rush");
const productB = productPattern("arena", ".?", "race");
const productC = productPattern("arena", ".?", "binding");
const productD = productPattern("package", ".?", "ride");
const artifactPath = productPattern("artifacts", pathSeparator, "plugins");
const lifecyclePath = productPattern("two", "-", "game");
const generatedProductPath = `${pathPrefix}(?:arena|${productA}|${productD})(?:${pathSeparator}|[._-])(?:generated|artifact|binding)`;
const forbiddenProductContent = [
  new RegExp(productA, "i"),
  new RegExp(productB, "i"),
  new RegExp(productC, "i"),
  new RegExp(productD, "i"),
  new RegExp(artifactPath, "i"),
  new RegExp(`${pathPrefix}${lifecyclePath}(?:${pathSeparator}|$)`, "i"),
  new RegExp(generatedProductPath, "i"),
];
const forbiddenProductPaths = [
  new RegExp(`${pathPrefix}${productA}${pathSuffix}`, "i"),
  new RegExp(`${pathPrefix}${productB}${pathSuffix}`, "i"),
  new RegExp(`${pathPrefix}arena${pathSuffix}`, "i"),
  new RegExp(`${pathPrefix}${productC}${pathSuffix}`, "i"),
  new RegExp(`${pathPrefix}${productD}${pathSuffix}`, "i"),
  new RegExp(`${pathPrefix}${artifactPath}(?:${pathSeparator}|$)`, "i"),
  new RegExp(`${pathPrefix}${lifecyclePath}${pathSuffix}`, "i"),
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
  test("boundary scan rejects consumer-owned identifiers and relocated product paths", async () => {
    const probeRoot = join(root, "test", "fixtures", ".sdk-boundary-probes");
    const pathProbeA = ["route", "rush", "boundary", "probe"].join("-");
    const pathProbeB = ["package", "ride"].join("-");
    const pathProbeC = ["arena", "generated"].join(".");
    const identifierProbe = ["Arena", "Binding"].join("");
    const packedPathName = [pathProbeB, "generated", "binding", "probe"].join("-");
    const packedPathProbe = join(root, "dist", `${packedPathName}.js`);
    const packedContentProbe = join(root, "dist", "generic-boundary-content-probe.js");
    await mkdir(probeRoot, { recursive: true });

    function runChildScan() {
      const childEnvironment = { ...process.env };
      delete childEnvironment.NODE_TEST_CONTEXT;
      childEnvironment.SDK_BOUNDARY_PATH_PROBE = "1";
      return spawnSync(process.execPath, ["--test", fileURLToPath(import.meta.url)], {
        cwd: root,
        encoding: "utf8",
        env: childEnvironment,
      });
    }

    function assertChildRejected(child, pattern) {
      const output = `${child.stdout}\n${child.stderr}`;
      assert.notEqual(child.status, 0, output);
      assert.match(output, pattern);
    }

    async function assertSourceProbeRejected(relativePath, content, pattern) {
      const path = join(probeRoot, relativePath);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
      try {
        assertChildRejected(runChildScan(), pattern);
      } finally {
        await rm(probeRoot, { recursive: true, force: true });
        await mkdir(probeRoot, { recursive: true });
      }
    }

    try {
      await assertSourceProbeRejected(
        join(pathProbeA, "fixture.json"),
        "{}\n",
        new RegExp(pathProbeA, "i"),
      );
      await assertSourceProbeRejected(
        join(pathProbeB, "generated-binding.ts"),
        "export const value = 1;\n",
        new RegExp(`${pathProbeB}.*generated-binding`, "i"),
      );
      await assertSourceProbeRejected(
        join("relocated", "examples", pathProbeC),
        "export const value = 1;\n",
        new RegExp(pathProbeC.replace(".", "\\."), "i"),
      );
      await assertSourceProbeRejected(
        "generic-content.ts",
        `export const binding = ${identifierProbe};\n`,
        new RegExp(identifierProbe, "i"),
      );

      await writeFile(packedPathProbe, "export default 1;\n");
      assertChildRejected(runChildScan(), new RegExp(packedPathName, "i"));
      await rm(packedPathProbe, { force: true });

      await writeFile(packedContentProbe, `export const binding = ${identifierProbe};\n`);
      assertChildRejected(runChildScan(), new RegExp(identifierProbe, "i"));
    } finally {
      await rm(probeRoot, { recursive: true, force: true });
      await rm(packedPathProbe, { force: true });
      await rm(packedContentProbe, { force: true });
    }
  });
}
