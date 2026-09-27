// crx plugins generate — SPEC-0054; otomatik üretilmiştir.
import { createPluginBinding } from "@ferdiunal/open-play-ts/player";
import type { PluginBinding as PluginBindingType, PluginMessageDescriptor, TypedPluginModule } from "@ferdiunal/open-play-ts/player";

export type SchemaInput = { readonly "delta": number; };
export type SchemaState = { readonly "position": bigint; };


export type Queries = {
};
export type Commands = {
};

export type ModuleMovement = Omit<TypedPluginModule<SchemaInput, SchemaState, never, never, "arena", "arena.movement">, "input" | "state" | "events" | "signals"> & {
  readonly input: PluginMessageDescriptor<SchemaInput, "arena", "arena.movement", "arena.movement.input">;
  readonly state: PluginMessageDescriptor<SchemaState, "arena", "arena.movement", "arena.movement.state">;
  readonly events: {
  };
  readonly signals: {
  };
};
export type Modules = {
  readonly "movement": ModuleMovement;
};

export const pluginArtifact = {"codecProfile":"plugin-v1-decimal-int64","commands":{},"modules":{"movement":{"authorityMode":"server_authoritative","deliveryClass":"ephemeral_snapshot","events":{},"input":{"burst":40,"delivery":"strict_input","maxBytes":512,"messageType":"arena.movement.input","ratePerSecond":20,"schema":"Input","schemaVersion":1},"interestPolicy":"player_self","moduleId":"arena.movement","sequencePolicy":"strict","signals":{},"state":{"burst":40,"delivery":"latest_state","maxBytes":512,"messageType":"arena.movement.state","ratePerSecond":20,"schema":"State","schemaVersion":1},"stateTtlMs":30000}},"pluginId":"arena","protocolVersion":1,"queries":{},"schemaSha256":"d1ff9ebf01f05b5c28977c43731f142f567f7aa26d153ae20a2e58bf39b0bce7","schemas":{"Input":{"additionalProperties":false,"properties":{"delta":{"format":"int32","maximum":32,"minimum":-32,"type":"integer"}},"required":["delta"],"type":"object"},"State":{"additionalProperties":false,"properties":{"position":{"format":"int64","maximum":1000000,"minimum":-1000000,"type":"integer"}},"required":["position"],"type":"object"}},"version":"1.0.0"} as const;
export const binding = createPluginBinding(pluginArtifact) as PluginBindingType<Queries, Commands, Modules>;
export const ArenaBinding = binding;
export const pluginId = "arena" as const;
export const schemaSha256 = "d1ff9ebf01f05b5c28977c43731f142f567f7aa26d153ae20a2e58bf39b0bce7" as const;
