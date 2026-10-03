import { CrxError, ErrorKind, createGameClient } from "@ferdiunal/open-play-ts";
import { createBrowserAdapter } from "@ferdiunal/open-play-ts/browser";
import { GenericFixtureBinding, schemaSha256 } from "./binding.generated.js";

export interface MultiModuleLifecycleOptions {
  readonly baseUrl: string;
  readonly environmentId: string;
  readonly onPrimaryState: (position: bigint) => void;
  readonly onSecondaryState: (position: bigint) => void;
  readonly waitForReconnect?: () => Promise<void>;
  readonly observeLifecycle?: (state: {
    readonly primary: "recovering" | "live" | "stale";
    readonly secondary: "recovering" | "live" | "stale";
    readonly primaryHasSnapshot: boolean;
    readonly secondaryHasCursor: boolean;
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

export async function runMultiModuleLifecycle(options: MultiModuleLifecycleOptions): Promise<void> {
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

    const fixture = client.plugin(GenericFixtureBinding, {
      pluginId: "generic-fixture",
      schemaSha256,
      protocolVersion: 1,
      codecProfile: "plugin-v1-decimal-int64",
      version: "1.0.0",
    });

    const connection = await client.realtime.connect();
    const [primaryScene, secondaryScene] = await Promise.all([
      connection.join(fixture.modules.primary, { kind: "PlayerSelf" }),
      connection.join(fixture.modules.secondary, { kind: "PlayerSelf" }),
    ]);
    const offPrimary = primaryScene.on(fixture.modules.primary.state, (state) => {
      options.onPrimaryState(state.position);
    });
    const offSecondary = secondaryScene.on(fixture.modules.secondary.state, (state) => {
      options.onSecondaryState(state.position);
    });

    try {
      await primaryScene.input.send(fixture.modules.primary.input, { delta: 1 });
      await secondaryScene.input.send(fixture.modules.secondary.input, { delta: 1 });

      options.observeLifecycle?.({
        primary: primaryScene.state,
        secondary: secondaryScene.state,
        primaryHasSnapshot: primaryScene.snapshot !== null,
        secondaryHasCursor: secondaryScene.cursor !== null,
      });

      if (options.waitForReconnect !== undefined) {
        await options.waitForReconnect();
        await waitForResumableRealtimeState(connection);
        await Promise.all([primaryScene.resume(), secondaryScene.resume()]);
      }

      let typedContractError = false;
      try {
        await primaryScene.input.send({ delta: 33 });
      } catch (error: unknown) {
        if (!(error instanceof CrxError) || error.kind !== ErrorKind.Contract) throw error;
        typedContractError = true;
      }
      if (!typedContractError) throw new Error("schema dışı generic fixture input'u kabul edildi");
    } finally {
      offPrimary();
      offSecondary();
      await Promise.all([primaryScene.leave(), secondaryScene.leave()]);
    }

    await client.session.logout();
  } finally {
    await client.dispose();
    await browser.dispose();
  }
}
