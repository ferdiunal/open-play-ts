/** Starts two owned generic gateways and invokes the existing lifecycle runner. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const gatewayPath = resolve(root, "test/generic-browser-gateway.mjs");
const runnerPath = resolve(root, "test/generic-multi-module-browser-e2e.mjs");
const environment = "01900000-0000-7000-8000-000000000003";

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode ?? 1);
  return new Promise((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("exit", (code) => resolveExit(code ?? 1));
  });
}

async function startGateway(label) {
  const child = spawn(process.execPath, [gatewayPath, "--port", "0", "--environment", environment], {
    cwd: root,
    env: process.env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  child.stdout.setEncoding("utf8");
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise((resolveReady, rejectReady) => {
    const timeout = setTimeout(() => rejectReady(new Error(`${label} gateway readiness timeout`)), 10_000);
    const onExit = (code, signal) => rejectReady(new Error(`${label} gateway exited before readiness: ${code ?? signal}`));
    child.once("exit", onExit);
    lines.on("line", (line) => {
      if (!line.startsWith("GENERIC_GATEWAY_READY ")) return;
      clearTimeout(timeout);
      child.off("exit", onExit);
      try {
        const descriptor = JSON.parse(line.slice("GENERIC_GATEWAY_READY ".length));
        assert.equal(descriptor.environment, environment);
        assert.match(descriptor.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
        resolveReady(descriptor);
      } catch (error) {
        rejectReady(error);
      }
    });
  });
  try {
    const descriptor = await ready;
    lines.close();
    return { child, descriptor };
  } catch (error) {
    lines.close();
    child.kill("SIGTERM");
    throw error;
  }
}

async function stopGateway(gateway) {
  if (gateway.child.exitCode !== null || gateway.child.signalCode !== null) return;
  gateway.child.kill("SIGTERM");
  await waitForExit(gateway.child);
}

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
