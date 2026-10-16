import { CrxError, createGameClient } from "@ferdiunal/open-play-ts";
import { createBrowserAdapter } from "@ferdiunal/open-play-ts/browser";
import { runMultiModuleLifecycle } from "./fixtures/generic-plugin/multi-module-lifecycle.js";

interface LifecycleObservation {
  readonly primary: "recovering" | "live" | "stale";
  readonly secondary: "recovering" | "live" | "stale";
  readonly primaryHasSnapshot: boolean;
  readonly secondaryHasCursor: boolean;
}

const parameters = new URLSearchParams(location.search);

function requiredParameter(name: string): string {
  const value = parameters.get(name);
  if (value === null || value.length === 0) throw new Error(`missing ${name}`);
  return value;
}

const browserId = requiredParameter("browser");
const environmentId = requiredParameter("environment");
const assertions: string[] = [];
const primaryStates: string[] = [];
const secondaryStates: string[] = [];
let lifecycle: LifecycleObservation | undefined;

function check(condition: boolean, label: string): void {
  if (!condition) throw new Error(`browser assertion failed: ${label}`);
  assertions.push(label);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function safeError(error: unknown): Record<string, unknown> {
  if (error instanceof CrxError) {
    return { ...error.toJSON(), message: error.message.slice(0, 400) };
  }
  if (error instanceof Error) {
    return { name: error.name, message: error.message.slice(0, 400) };
  }
  return { name: "UnknownError", message: String(error).slice(0, 400) };
}

async function report(body: Record<string, unknown>): Promise<void> {
  const response = await fetch("/__e2e/result", {
    method: "POST",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ browserId, ...body }),
  });
  if (!response.ok) throw new Error(`result endpoint returned ${response.status}`);
}

async function waitForReconnect(): Promise<void> {
  const dropped = await fetch("/__e2e/drop", { method: "POST", cache: "no-store" });
  if (!dropped.ok) throw new Error(`drop endpoint returned ${dropped.status}`);
  const payload = (await dropped.json()) as { readonly generation?: unknown };
  if (!Number.isInteger(payload.generation) || Number(payload.generation) < 1) {
    throw new Error("drop endpoint returned an invalid WebSocket generation");
  }
  const generation = Number(payload.generation);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const response = await fetch(`/__e2e/reconnected?after=${generation}`, { cache: "no-store" });
    if (response.status === 200) {
      check(true, "transport reconnected through a fresh WebSocket");
      return;
    }
    if (response.status !== 204) throw new Error(`reconnect endpoint returned ${response.status}`);
    await delay(50);
  }
  throw new Error("WebSocket reconnect deadline exceeded");
}

async function bootstrapCookieSession(): Promise<void> {
  const browser = createBrowserAdapter({ journal: "indexeddb" });
  const client = createGameClient({
    playerOptions: {
      baseUrl: location.origin,
      environmentId,
      auth: { mode: "cookie" },
      browser,
    },
  });
  try {
    await client.session.signUpEmail({
      email: `spec0363-${browserId}-${crypto.randomUUID()}@browser-e2e.invalid`,
      password: `E2e!-${crypto.randomUUID()}-aA9`,
      displayName: `SPEC-0363 Browser ${browserId}`,
    });
    check(client.session.state.status === "authenticated", "secure cookie session created in browser");
  } finally {
    await client.dispose();
    await browser.dispose();
  }
}

try {
  await bootstrapCookieSession();
  await runMultiModuleLifecycle({
    baseUrl: location.origin,
    environmentId,
    onPrimaryState: (position) => primaryStates.push(position.toString()),
    onSecondaryState: (position) => secondaryStates.push(position.toString()),
    waitForReconnect,
    observeLifecycle: (state) => {
      lifecycle = state;
    },
  });

  check(primaryStates.includes("1"), "generated primary module decoded bigint state");
  check(secondaryStates.includes("1"), "generated secondary module decoded bigint state");
  check(lifecycle?.primary === "live" && lifecycle.secondary === "live", "both fixture modules reached live state");
  check(
    lifecycle?.primaryHasSnapshot === true && lifecycle.secondaryHasCursor === true,
    "snapshot and cursor were retained before explicit resume",
  );

  await report({
    status: "PASS",
    assertions,
    primaryStates,
    secondaryStates,
    lifecycle,
  });
  document.body.textContent = `SPEC-0363 GENERIC MULTI-MODULE BROWSER ${browserId} PASS`;
} catch (error: unknown) {
  document.body.textContent = `SPEC-0363 GENERIC MULTI-MODULE BROWSER ${browserId} FAIL`;
  try {
    await report({ status: "FAIL", assertions, error: safeError(error) });
  } catch {
    // The owning Node process has a bounded timeout and captures early Chromium exit.
  }
}
