import { CrxError, ErrorKind, createGameClient } from "@ferdiunal/open-play-ts";
import { createBrowserAdapter } from "@ferdiunal/open-play-ts/browser";
import { ArenaBinding, schemaSha256 as arenaSchemaSha256 } from "./arena.generated.js";
import {
  RouteRushBinding,
  schemaSha256 as routeRushSchemaSha256,
} from "./route-rush.generated.js";

/** İki generated plugin'i aynı player/realtime sahibiyle çalıştıran örnek girdiler. */
export interface TwoGameLifecycleOptions {
  readonly baseUrl: string;
  readonly environmentId: string;
  readonly onArenaState: (position: bigint) => void;
  readonly onRouteRushState: (progressMm: bigint, delivered: boolean) => void;
  /** Test veya UI, socket yeniden bağlandıktan sonra explicit resume akışını tetikler. */
  readonly waitForReconnect?: () => Promise<void>;
  readonly observeLifecycle?: (state: {
    readonly arena: "recovering" | "live" | "stale";
    readonly routeRush: "recovering" | "live" | "stale";
    readonly arenaHasSnapshot: boolean;
    readonly routeRushHasCursor: boolean;
  }) => void;
}

const resumableRealtimeStates = new Set(["ready", "live", "recovering"]);

async function waitForResumableRealtimeState(connection: {
  readonly state: { readonly status: string };
}): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (resumableRealtimeStates.has(connection.state.status)) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new CrxError(ErrorKind.Realtime);
}

/**
 * Restore/auth → pin → connect/join → typed on/send → snapshot/cursor/resume →
 * typed error → unsubscribe/leave → server logout/dispose yaşam döngüsü.
 */
export async function runTwoGameLifecycle(options: TwoGameLifecycleOptions): Promise<void> {
  const browser = createBrowserAdapter({ journal: "indexeddb" });
  const client = createGameClient({
    playerOptions: {
      baseUrl: options.baseUrl,
      environmentId: options.environmentId,
      auth: { mode: "cookie" },
      browser,
    },
  });

  try {
    const restored = await client.session.restore();
    if (restored.status !== "authenticated") throw new CrxError(ErrorKind.Auth);

    const arena = client.plugin(ArenaBinding, {
      pluginId: "arena",
      schemaSha256: arenaSchemaSha256,
      protocolVersion: 1,
      codecProfile: "plugin-v1-decimal-int64",
      version: "1.0.0",
    });
    const routeRush = client.plugin(RouteRushBinding, {
      pluginId: "route-rush",
      schemaSha256: routeRushSchemaSha256,
      protocolVersion: 1,
      codecProfile: "plugin-v1-decimal-int64",
      version: "1.0.0",
    });

    const connection = await client.realtime.connect();
    const [arenaScene, routeRushScene] = await Promise.all([
      connection.join(arena.modules.movement, { kind: "PlayerSelf" }),
      connection.join(routeRush.modules.delivery, { kind: "PlayerSelf" }),
    ]);
    const offArena = arenaScene.on(arena.modules.movement.state, (state) => {
      options.onArenaState(state.position);
    });
    const offRouteRush = routeRushScene.on(routeRush.modules.delivery.state, (state) => {
      options.onRouteRushState(state.progressMm, state.delivered);
    });

    try {
      await arenaScene.input.send(arena.modules.movement.input, { delta: 1 });
      await routeRushScene.input.send(routeRush.modules.delivery.input, {
        progressDeltaMm: 1_000,
      });

      options.observeLifecycle?.({
        arena: arenaScene.state,
        routeRush: routeRushScene.state,
        arenaHasSnapshot: arenaScene.snapshot !== null,
        routeRushHasCursor: routeRushScene.cursor !== null,
      });

      if (options.waitForReconnect !== undefined) {
        await options.waitForReconnect();
        await waitForResumableRealtimeState(connection);
        await Promise.all([arenaScene.resume(), routeRushScene.resume()]);
      }

      let typedContractError = false;
      try {
        await arenaScene.input.send({ delta: 33 });
      } catch (error: unknown) {
        if (!(error instanceof CrxError) || error.kind !== ErrorKind.Contract) throw error;
        typedContractError = true;
      }
      if (!typedContractError) throw new Error("schema dışı Arena input'u kabul edildi");
    } finally {
      offArena();
      offRouteRush();
      await Promise.all([arenaScene.leave(), routeRushScene.leave()]);
    }

    await client.session.logout();
  } finally {
    await client.dispose();
    await browser.dispose();
  }
}
