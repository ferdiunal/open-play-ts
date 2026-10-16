import test from "node:test";
import assert from "node:assert/strict";
import { environment, startGateway, stopGateway } from "./generic-browser-gateway-process.mjs";

test("owned generic gateway serves the cookie, CSRF, session, and ticket contract", async () => {
  const gateway = await startGateway("contract");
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
    await stopGateway(gateway);
  }
});

test("gateway startup reaps a child that exits before readiness", async () => {
  let child;
  await assert.rejects(
    startGateway("early exit", {
      commandArgs: ["--input-type=module", "-e", "process.exit(17)"],
      timeoutMs: 250,
      onChild: (started) => { child = started; },
    }),
    /exited before readiness/,
  );
  assert.ok(child);
  assert.notEqual(child.exitCode, null);
  assert.equal(child.signalCode, null);
  assert.equal(child.listenerCount("exit"), 0);
  assert.equal(child.listenerCount("error"), 0);
});

test("gateway startup kills and awaits a child that never becomes ready", async () => {
  let child;
  await assert.rejects(
    startGateway("readiness timeout", {
      commandArgs: ["--input-type=module", "-e", "setInterval(() => {}, 1000)"],
      timeoutMs: 50,
      onChild: (started) => { child = started; },
    }),
    /gateway readiness timeout/,
  );
  assert.ok(child);
  assert.equal(child.exitCode, null);
  assert.notEqual(child.signalCode, null);
  assert.equal(child.listenerCount("exit"), 0);
  assert.equal(child.listenerCount("error"), 0);
});
