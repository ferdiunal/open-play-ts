import type { RealtimeSubscription } from "@ferdiunal/open-play-ts/realtime";
import {
  ArenaBinding,
  type Modules as ArenaModules,
  type SchemaState as ArenaState,
} from "../examples/arena.generated.js";
import {
  RouteRushBinding,
  type Modules as RouteRushModules,
  type SchemaState as RouteRushState,
} from "../examples/route-rush.generated.js";

declare const arenaScene: RealtimeSubscription<ArenaModules["movement"]>;
declare const routeRushScene: RealtimeSubscription<RouteRushModules["delivery"]>;

void arenaScene.input.send(ArenaBinding.modules.movement.input, { delta: 32 });
void routeRushScene.input.send(RouteRushBinding.modules.delivery.input, {
  progressDeltaMm: 5_000,
});
const stopArena = arenaScene.on(ArenaBinding.modules.movement.state, (payload) => {
  const exactPosition: bigint = payload.position;
  void exactPosition;
});
const stopRouteRush = routeRushScene.on(RouteRushBinding.modules.delivery.state, (payload) => {
  const exactProgress: bigint = payload.progressMm;
  const delivered: boolean = payload.delivered;
  void exactProgress;
  void delivered;
});
stopArena();
stopRouteRush();

const arenaState: ArenaState = { position: 1_000_000n };
const routeRushState: RouteRushState = { delivered: false, progressMm: 100_000n };
void arenaState;
void routeRushState;

// @ts-expect-error RouteRush descriptor'ı Arena subscription'ına gönderilemez.
void arenaScene.input.send(RouteRushBinding.modules.delivery.input, { delta: 1 });
// @ts-expect-error Arena input alanı number'dır; string kabul etmez.
void arenaScene.input.send({ delta: "1" });
// @ts-expect-error int64 state alanı number değil bigint'tir.
const lossyRouteRushState: RouteRushState = { delivered: false, progressMm: 1 };
void lossyRouteRushState;
