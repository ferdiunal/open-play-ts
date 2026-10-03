/** Starts two owned generic gateways and invokes the existing lifecycle runner. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { environment, startGateway, stopGateway, waitForExit } from "./generic-browser-gateway-process.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runnerPath = resolve(root, "test/generic-multi-module-browser-e2e.mjs");

const gateways = [];
let runner;
try {
  const gatewayA = await startGateway("A");
  gateways.push(gatewayA);
  const gatewayB = await startGateway("B");
  gateways.push(gatewayB);
  assert.notEqual(gateways[0].descriptor.origin, gateways[1].descriptor.origin);
  runner = spawn(process.execPath, [
    runnerPath,
    "--gateway-a", gateways[0].descriptor.origin,
    "--gateway-b", gateways[1].descriptor.origin,
    "--environment", environment,
  ], { cwd: root, env: process.env, stdio: "inherit" });
  const code = await waitForExit(runner);
  if (code !== 0) throw new Error(`generic lifecycle runner exited with status ${code}`);
  console.log("GENERIC BROWSER OWNED GATE PASS");
} finally {
  if (runner && runner.exitCode === null && runner.signalCode === null) {
    runner.kill("SIGTERM");
    await Promise.race([waitForExit(runner), new Promise((resolveExit) => setTimeout(resolveExit, 2_000))]);
  }
  await Promise.allSettled(gateways.map(stopGateway));
}
