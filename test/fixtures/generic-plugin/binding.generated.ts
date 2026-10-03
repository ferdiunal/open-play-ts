// crx plugins generate — SPEC-0054; otomatik üretilmiştir.
import { createPluginBinding } from "@ferdiunal/open-play-ts/player";
import type { PluginBinding as PluginBindingType, PluginMessageDescriptor, TypedPluginModule } from "@ferdiunal/open-play-ts/player";

export type SchemaInput = { readonly "delta": number; };
export type SchemaState = { readonly "position": bigint; };


export type Queries = {
};
export type Commands = {
};

export type ModulePrimary = Omit<TypedPluginModule<SchemaInput, SchemaState, never, never, "generic-fixture", "generic-fixture.primary">, "input" | "state" | "events" | "signals"> & {
  readonly input: PluginMessageDescriptor<SchemaInput, "generic-fixture", "generic-fixture.primary", "generic-fixture.primary.input">;
  readonly state: PluginMessageDescriptor<SchemaState, "generic-fixture", "generic-fixture.primary", "generic-fixture.primary.state">;
  readonly events: {
  };
  readonly signals: {
  };
};
export type ModuleSecondary = Omit<TypedPluginModule<SchemaInput, SchemaState, never, never, "generic-fixture", "generic-fixture.secondary">, "input" | "state" | "events" | "signals"> & {
  readonly input: PluginMessageDescriptor<SchemaInput, "generic-fixture", "generic-fixture.secondary", "generic-fixture.secondary.input">;
  readonly state: PluginMessageDescriptor<SchemaState, "generic-fixture", "generic-fixture.secondary", "generic-fixture.secondary.state">;
  readonly events: {
  };
  readonly signals: {
  };
};
export type Modules = {
  readonly "primary": ModulePrimary;
  readonly "secondary": ModuleSecondary;
};

export const pluginArtifact = {"codecProfile":"plugin-v1-decimal-int64","commands":{},"modules":{"primary":{"authorityMode":"server_authoritative","deliveryClass":"ephemeral_snapshot","events":{},"input":{"burst":40,"delivery":"strict_input","maxBytes":512,"messageType":"generic-fixture.primary.input","ratePerSecond":20,"schema":"Input","schemaVersion":1},"interestPolicy":"player_self","moduleId":"generic-fixture.primary","sequencePolicy":"strict","signals":{},"state":{"burst":40,"delivery":"latest_state","maxBytes":512,"messageType":"generic-fixture.primary.state","ratePerSecond":20,"schema":"State","schemaVersion":1},"stateTtlMs":30000},"secondary":{"authorityMode":"server_authoritative","deliveryClass":"ephemeral_snapshot","events":{},"input":{"burst":40,"delivery":"strict_input","maxBytes":512,"messageType":"generic-fixture.secondary.input","ratePerSecond":20,"schema":"Input","schemaVersion":1},"interestPolicy":"player_self","moduleId":"generic-fixture.secondary","sequencePolicy":"strict","signals":{},"state":{"burst":40,"delivery":"latest_state","maxBytes":512,"messageType":"generic-fixture.secondary.state","ratePerSecond":20,"schema":"State","schemaVersion":1},"stateTtlMs":30000}},"pluginId":"generic-fixture","protocolVersion":1,"queries":{},"schemaSha256":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","schemas":{"Input":{"additionalProperties":false,"properties":{"delta":{"format":"int32","maximum":32,"minimum":-32,"type":"integer"}},"required":["delta"],"type":"object"},"State":{"additionalProperties":false,"properties":{"position":{"format":"int64","maximum":1000000,"minimum":-1000000,"type":"integer"}},"required":["position"],"type":"object"}},"version":"1.0.0"} as const;
export const binding = createPluginBinding(pluginArtifact) as PluginBindingType<Queries, Commands, Modules>;
export const GenericFixtureBinding = binding;
export const pluginId = "generic-fixture" as const;
export const schemaSha256 = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" as const;
