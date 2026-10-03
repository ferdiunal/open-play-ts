import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("generic lifecycle browser gate has an explicit npm entrypoint and requires supplied gateways", async () => {
  const manifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
  assert.equal(manifest.scripts["test:browser"], "node test/browser.mjs");
  assert.equal(manifest.scripts["test:browser:generic"], "node test/generic-multi-module-browser-e2e.mjs");
  assert.equal(manifest.scripts["test:browser:generic:owned"], "node test/generic-multi-module-browser-gate.mjs");

  const result = spawnSync("npm", ["run", "--silent", "test:browser:generic"], {
    cwd: root,
    encoding: "utf8",
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.notEqual(result.status, 0, output);
  assert.match(output, /--gateway-a is required/);
});

test("publish workflow invokes the owned generic lifecycle gate after the existing browser gate", async () => {
  const workflow = await readFile(resolve(root, ".github/workflows/publish.yml"), "utf8");
  const existingBrowserGate = workflow.indexOf("run: npm run test:browser\n");
  const ownedGenericGate = workflow.indexOf("run: npm run test:browser:generic:owned\n");
  const bundleGate = workflow.indexOf("run: npm run check:bundle\n");

  assert.ok(existingBrowserGate >= 0, "existing browser gate is missing");
  assert.ok(ownedGenericGate > existingBrowserGate, "owned generic browser gate must run after the existing browser gate");
  assert.ok(bundleGate > ownedGenericGate, "bundle gate must remain after the owned generic browser gate");
  assert.match(workflow, /- name: Run generic multi-module browser lifecycle test\n\s+run: npm run test:browser:generic:owned\n/);
});
