import type { RealtimeSubscription } from "@ferdiunal/open-play-ts/realtime";
import {
  GenericFixtureBinding,
  type Modules as FixtureModules,
  type SchemaState as FixtureState,
} from "./fixtures/generic-plugin/binding.generated.js";

declare const primaryScene: RealtimeSubscription<FixtureModules["primary"]>;
declare const secondaryScene: RealtimeSubscription<FixtureModules["secondary"]>;

void primaryScene.input.send(GenericFixtureBinding.modules.primary.input, { delta: 32 });
void secondaryScene.input.send(GenericFixtureBinding.modules.secondary.input, { delta: -32 });
const stopPrimary = primaryScene.on(GenericFixtureBinding.modules.primary.state, (payload) => {
  const exactPosition: bigint = payload.position;
  void exactPosition;
});
const stopSecondary = secondaryScene.on(GenericFixtureBinding.modules.secondary.state, (payload) => {
  const exactPosition: bigint = payload.position;
  void exactPosition;
});
stopPrimary();
stopSecondary();

const fixtureState: FixtureState = { position: 1_000_000n };
void fixtureState;

// @ts-expect-error Secondary descriptor cannot be sent to the primary subscription.
void primaryScene.input.send(GenericFixtureBinding.modules.secondary.input, { delta: 1 });
// @ts-expect-error Input fields are numbers, not strings.
void primaryScene.input.send({ delta: "1" });
// @ts-expect-error int64 state fields are bigint, not number.
const lossyFixtureState: FixtureState = { position: 1 };
void lossyFixtureState;
