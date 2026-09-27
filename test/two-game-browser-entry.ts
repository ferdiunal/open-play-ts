import { CrxError, createGameClient } from "@ferdiunal/open-play-ts";
import { createBrowserAdapter } from "@ferdiunal/open-play-ts/browser";
import { runTwoGameLifecycle } from "../examples/two-game-lifecycle.js";

interface LifecycleObservation {
  readonly arena: "recovering" | "live" | "stale";
  readonly routeRush: "recovering" | "live" | "stale";
  readonly arenaHasSnapshot: boolean;
  readonly routeRushHasCursor: boolean;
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
const arenaStates: string[] = [];
const routeRushStates: Array<{ readonly progressMm: string; readonly delivered: boolean }> = [];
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
      email: `spec0053-${browserId}-${crypto.randomUUID()}@browser-e2e.invalid`,
      password: `E2e!-${crypto.randomUUID()}-aA9`,
      displayName: `SPEC-0053 Browser ${browserId}`,
    });
    check(client.session.state.status === "authenticated", "secure cookie session created in browser");
  } finally {
    await client.dispose();
    await browser.dispose();
  }
}

try {
  await bootstrapCookieSession();
  await runTwoGameLifecycle({
    baseUrl: location.origin,
    environmentId,
    onArenaState: (position) => arenaStates.push(position.toString()),
    onRouteRushState: (progressMm, delivered) => {
      routeRushStates.push({ progressMm: progressMm.toString(), delivered });
    },
    waitForReconnect,
    observeLifecycle: (state) => {
      lifecycle = state;
    },
  });

  check(arenaStates.includes("1"), "generated Arena binding decoded bigint state");
  check(
    routeRushStates.some((state) => state.progressMm === "1000" && !state.delivered),
    "generated RouteRush binding decoded isolated bigint state",
  );
  check(lifecycle?.arena === "live" && lifecycle.routeRush === "live", "both plugin scenes reached live state");
  check(
    lifecycle?.arenaHasSnapshot === true && lifecycle.routeRushHasCursor === true,
    "snapshot and cursor were retained before explicit resume",
  );

  await report({
    status: "PASS",
    assertions,
    arenaStates,
    routeRushStates,
    lifecycle,
  });
  document.body.textContent = `SPEC-0053 TWO-GAME BROWSER ${browserId} PASS`;
} catch (error: unknown) {
  document.body.textContent = `SPEC-0053 TWO-GAME BROWSER ${browserId} FAIL`;
  try {
    await report({ status: "FAIL", assertions, error: safeError(error) });
  } catch {
    // The owning Node process has a bounded timeout and captures early Chromium exit.
  }
}
