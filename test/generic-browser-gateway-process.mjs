/** Owned child-process lifecycle for the generic browser gate. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const gatewayPath = resolve(root, "test/generic-browser-gateway.mjs");
export const environment = "01900000-0000-7000-8000-000000000003";

export function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode ?? 1);
  return new Promise((resolveExit, rejectExit) => {
    const cleanup = () => {
      child.off("error", onError);
      child.off("exit", onExit);
    };
    const onError = (error) => {
      cleanup();
      rejectExit(error);
    };
    const onExit = (code) => {
      cleanup();
      resolveExit(code ?? 1);
    };
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

export async function stopChild(child) {
  const exited = waitForExit(child);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  await exited;
}

export async function startGateway(label, {
  command = process.execPath,
  commandArgs = [gatewayPath, "--port", "0", "--environment", environment],
  timeoutMs = 10_000,
  onChild,
} = {}) {
  const child = spawn(command, commandArgs, {
    cwd: root,
    env: process.env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  onChild?.(child);
  child.stdout.setEncoding("utf8");
  const lines = createInterface({ input: child.stdout });
  let timeout;
  let onExit;
  let onError;

  const clearReadiness = () => {
    if (timeout !== undefined) {
      clearTimeout(timeout);
      timeout = undefined;
    }
    if (onExit !== undefined) {
      child.off("exit", onExit);
      onExit = undefined;
    }
    if (onError !== undefined) {
      child.off("error", onError);
      onError = undefined;
    }
  };

  const ready = new Promise((resolveReady, rejectReady) => {
    timeout = setTimeout(() => rejectReady(new Error(`${label} gateway readiness timeout`)), timeoutMs);
    onExit = (code, signal) => rejectReady(new Error(`${label} gateway exited before readiness: ${code ?? signal}`));
    onError = (error) => rejectReady(error);
    child.once("exit", onExit);
    child.once("error", onError);
    lines.on("line", (line) => {
      if (!line.startsWith("GENERIC_GATEWAY_READY ")) return;
      clearReadiness();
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
    clearReadiness();
    lines.close();
    await stopChild(child);
    throw error;
  } finally {
    clearReadiness();
  }
}

export async function stopGateway(gateway) {
  await stopChild(gateway.child);
}
