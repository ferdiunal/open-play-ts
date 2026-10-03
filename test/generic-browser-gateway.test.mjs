import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const gatewayPath = resolve(root, "test/generic-browser-gateway.mjs");
const environment = "01900000-0000-7000-8000-000000000003";

async function waitForChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await once(child, "exit");
}

async function stopChild(child) {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
    return;
  }
  await waitForChild(child);
}

async function startGateway({
  command = process.execPath,
  commandArgs = [gatewayPath, "--port", "0", "--environment", environment],
  timeoutMs = 5_000,
  onChild,
} = {}) {
  const child = spawn(command, commandArgs, {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  onChild?.(child);
  child.stderr.setEncoding("utf8");
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  let timeout;
  let onExit;
  const ready = new Promise((resolveReady, rejectReady) => {
    timeout = setTimeout(() => rejectReady(new Error(`gateway readiness timeout\n${stderr}`)), timeoutMs);
    onExit = (code, signal) => rejectReady(new Error(`gateway exited before readiness: ${code ?? signal}\n${stderr}`));
    child.once("exit", onExit);
    lines.on("line", (line) => {
      if (!line.startsWith("GENERIC_GATEWAY_READY ")) return;
      clearTimeout(timeout);
      child.off("exit", onExit);
      try { resolveReady(JSON.parse(line.slice("GENERIC_GATEWAY_READY ".length))); }
      catch (error) { rejectReady(error); }
    });
  });
  try {
    const descriptor = await ready;
    return {
      child,
      descriptor,
      async close() {
        lines.close();
        await stopChild(child);
      },
    };
  } catch (error) {
    lines.close();
    await stopChild(child);
    throw error;
  } finally {
    clearTimeout(timeout);
    if (onExit !== undefined) child.off("exit", onExit);
  }
}

test("owned generic gateway serves the cookie, CSRF, session, and ticket contract", async () => {
  const gateway = await startGateway();
  try {
    const origin = gateway.descriptor.origin;
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);

    const health = await fetch(`${origin}/__health`);
    assert.equal(health.status, 200);

    const csrf = await fetch(`${origin}/v1/auth/csrf`, {
      headers: { "x-crx-env": environment },
    });
    assert.equal(csrf.status, 200);
    const csrfToken = csrf.headers.get("x-csrf-token");
    assert.ok(csrfToken);

    const signUp = await fetch(`${origin}/v1/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-crx-env": environment,
        "x-csrf-token": csrfToken,
      },
      body: JSON.stringify({ email: "fixture@example.test", password: "password", display_name: "Fixture" }),
    });
    assert.equal(signUp.status, 200);
    const cookie = signUp.headers.get("set-cookie");
    assert.match(cookie ?? "", /generic_session=/);

    const session = await fetch(`${origin}/v1/auth/session`, {
      headers: { "x-crx-env": environment, cookie: cookie.split(";", 1)[0] },
    });
    assert.equal(session.status, 200);
    assert.equal((await session.json()).environment_id, environment);

    const ticket = await fetch(`${origin}/v1/realtime/tickets`, {
      method: "POST",
      headers: {
        "x-crx-env": environment,
        "x-csrf-token": csrfToken,
        cookie: cookie.split(";", 1)[0],
      },
      body: "{}",
    });
    assert.equal(ticket.status, 200);
    assert.equal(typeof (await ticket.json()).ticket, "string");
  } finally {
    await gateway.close();
  }
});

test("gateway startup reaps a child that exits before readiness", async () => {
  let child;
  await assert.rejects(
    startGateway({
      commandArgs: ["--input-type=module", "-e", "process.exit(17)"],
      timeoutMs: 250,
      onChild: (started) => { child = started; },
    }),
    /exited before readiness/,
  );
  assert.ok(child);
  assert.notEqual(child.exitCode, null);
  assert.equal(child.signalCode, null);
});

test("gateway startup kills and awaits a child that never becomes ready", async () => {
  let child;
  await assert.rejects(
    startGateway({
      commandArgs: ["--input-type=module", "-e", "setInterval(() => {}, 1000)"],
      timeoutMs: 50,
      onChild: (started) => { child = started; },
    }),
    /gateway readiness timeout/,
  );
  assert.ok(child);
  assert.equal(child.exitCode, null);
  assert.notEqual(child.signalCode, null);
});
